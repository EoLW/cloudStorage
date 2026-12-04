import {
	adminFavorites,
	adminRecentItems,
	and,
	count,
	desc,
	driveNodes,
	eq,
	inArray,
	isNull,
	objectPlacements,
	shareLinks,
	storageConnections,
} from "@cloudstorage/db";
import { z } from "zod";
import type { Context } from "../context";
import { createFileSpace } from "../file-space";
import { protectedProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import { notFound } from "../lib/errors";
import { withSuffix } from "../lib/names";
import {
	buildBreadcrumb,
	getActiveNode,
	getChildren,
	getFolder,
	getNodeById,
	sortNodes,
} from "../lib/nodes";
import { toFileNode } from "../lib/serialize";

const parentIdSchema = z.string().min(1).nullable().optional();

async function favoriteIds(
	context: Pick<Context, "db" | "user">,
	nodeIds: string[],
) {
	if (!context.user || !nodeIds.length) return new Set<string>();
	const rows = await context.db
		.select({ nodeId: adminFavorites.nodeId })
		.from(adminFavorites)
		.where(
			and(
				eq(adminFavorites.userId, context.user.id),
				inArray(adminFavorites.nodeId, nodeIds),
			),
		);
	return new Set(rows.map((row) => row.nodeId));
}

async function childCounts(context: Pick<Context, "db">, folderIds: string[]) {
	if (!folderIds.length) return new Map<string, number>();
	const rows = await context.db
		.select({ parentId: driveNodes.parentId, total: count() })
		.from(driveNodes)
		.where(
			and(
				inArray(driveNodes.parentId, folderIds),
				isNull(driveNodes.deletedAt),
			),
		)
		.groupBy(driveNodes.parentId);
	return new Map(rows.map((row) => [row.parentId ?? "", Number(row.total)]));
}

async function connectionNamesForNodes(
	context: Pick<Context, "db">,
	nodeIds: string[],
): Promise<Map<string, string>> {
	if (!nodeIds.length) return new Map();
	const rows = await context.db
		.select({
			nodeId: objectPlacements.nodeId,
			name: storageConnections.name,
			createdAt: objectPlacements.createdAt,
		})
		.from(objectPlacements)
		.innerJoin(
			storageConnections,
			eq(objectPlacements.connectionId, storageConnections.id),
		)
		.where(
			and(
				inArray(objectPlacements.nodeId, nodeIds),
				eq(objectPlacements.status, "active"),
			),
		)
		.orderBy(desc(objectPlacements.createdAt));
	const map = new Map<string, string>();
	for (const row of rows) {
		if (!map.has(row.nodeId)) map.set(row.nodeId, row.name);
	}
	return map;
}

async function toNodeList(
	context: Context,
	rows: Awaited<ReturnType<typeof getChildren>>,
) {
	const ids = rows.map((row) => row.id);
	const favorites = await favoriteIds(context, ids);
	const folders = rows
		.filter((row) => row.type === "folder")
		.map((row) => row.id);
	const counts = await childCounts(context, folders);
	const names = await connectionNamesForNodes(context, ids);
	return rows.map((row) =>
		toFileNode(row, {
			isFavorite: favorites.has(row.id),
			childCount: row.type === "folder" ? (counts.get(row.id) ?? 0) : undefined,
			storageConnectionName:
				row.type === "file" ? (names.get(row.id) ?? null) : null,
		}),
	);
}

export const filesRouter = {
	list: protectedProcedure
		.input(
			z.object({
				parentId: parentIdSchema,
				sort: z.enum(["name", "size", "createdAt", "updatedAt"]).optional(),
				direction: z.enum(["asc", "desc"]).optional(),
				type: z.enum(["all", "file", "folder"]).optional(),
				view: z.enum(["list", "grid"]).optional(),
				cursor: z.string().optional(),
				limit: z.number().int().min(1).max(500).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const parentId = input.parentId ?? null;
			if (parentId) await getFolder(context.db, parentId);
			let rows = await getChildren(context.db, parentId);
			if (input.type && input.type !== "all") {
				rows = rows.filter((row) => row.type === input.type);
			}
			const sorted = await sortNodes(
				rows,
				input.sort ?? "name",
				input.direction ?? "asc",
			);
			const limit = input.limit ?? 200;
			let startIndex = 0;
			if (input.cursor) {
				const index = sorted.findIndex((row) => row.id === input.cursor);
				startIndex = index >= 0 ? index + 1 : 0;
			}
			const page = sorted.slice(startIndex, startIndex + limit);
			const items = await toNodeList(context, page);
			const parent = parentId ? await getNodeById(context.db, parentId) : null;
			return {
				items,
				breadcrumb: await buildBreadcrumb(context.db, parentId),
				parent: parent
					? toFileNode(parent, {
							isFavorite: (await favoriteIds(context, [parent.id])).has(
								parent.id,
							),
						})
					: null,
				total: sorted.length,
				nextCursor:
					startIndex + limit < sorted.length
						? (page[page.length - 1]?.id ?? null)
						: null,
			};
		}),

	get: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const node = await getActiveNode(context.db, input.id);
			const placements = await context.db
				.select({
					id: objectPlacements.id,
					connectionName: storageConnections.name,
					connectionType: storageConnections.type,
					size: objectPlacements.size,
					checksum: objectPlacements.checksum,
					status: objectPlacements.status,
				})
				.from(objectPlacements)
				.innerJoin(
					storageConnections,
					eq(objectPlacements.connectionId, storageConnections.id),
				)
				.where(eq(objectPlacements.nodeId, node.id));
			const shareRows = await context.db
				.select({ id: shareLinks.id })
				.from(shareLinks)
				.where(
					and(eq(shareLinks.nodeId, node.id), isNull(shareLinks.revokedAt)),
				);
			const favorites = await favoriteIds(context, [node.id]);
			return {
				node: toFileNode(node, { isFavorite: favorites.has(node.id) }),
				placements: placements.map((row) => ({
					...row,
					size: Number(row.size),
					connectionType: row.connectionType as string,
				})),
				shareCount: shareRows.length,
			};
		}),

	createFolder: protectedProcedure
		.input(
			z.object({ parentId: parentIdSchema, name: z.string().min(1).max(255) }),
		)
		.handler(async ({ input, context }) => {
			const fileSpace = createFileSpace(context);
			const created = await fileSpace.createFolder({
				parentId: input.parentId ?? null,
				name: input.name,
				actorId: context.user.id,
				actorName: context.user.name,
			});
			await writeAudit(context, {
				action: "file.create_folder",
				resourceType: "node",
				resourceId: created.id,
				metadata: { name: created.name, parentId: created.parentId },
			});
			return { node: toFileNode(created) };
		}),

	createTextFile: protectedProcedure
		.input(
			z.object({
				parentId: parentIdSchema,
				name: z.string().min(1).max(255),
				content: z.string().max(10 * 1024 * 1024),
			}),
		)
		.handler(async ({ input, context }) => {
			const fileSpace = createFileSpace(context);
			const result = await fileSpace.commitFile({
				parentId: input.parentId ?? null,
				name: input.name,
				conflict: "fail",
				source: {
					kind: "bytes",
					content: Buffer.from(input.content, "utf8"),
				},
				actorId: context.user.id,
				actorName: context.user.name,
			});
			if (result.skipped) throw notFound("文件创建失败");
			const created = result.node;
			await writeAudit(context, {
				action: "file.upload",
				resourceType: "node",
				resourceId: created.id,
				metadata: {
					name: created.name,
					size: Number(created.size),
					mode: "text",
				},
			});
			return { node: toFileNode(created) };
		}),

	rename: protectedProcedure
		.input(
			z.object({ id: z.string().min(1), name: z.string().min(1).max(255) }),
		)
		.handler(async ({ input, context }) => {
			const fileSpace = createFileSpace(context);
			const { node: updated, previousName } = await fileSpace.rename({
				nodeId: input.id,
				name: input.name,
				actorId: context.user.id,
				actorName: context.user.name,
			});
			await writeAudit(context, {
				action: "file.rename",
				resourceType: "node",
				resourceId: updated.id,
				metadata: { from: previousName, to: updated.name },
			});
			const favorites = await favoriteIds(context, [updated.id]);
			return {
				node: toFileNode(updated, { isFavorite: favorites.has(updated.id) }),
			};
		}),

	move: protectedProcedure
		.input(
			z.object({
				ids: z.array(z.string().min(1)).min(1),
				targetId: parentIdSchema,
			}),
		)
		.handler(async ({ input, context }) => {
			const fileSpace = createFileSpace(context);
			const targetId = input.targetId ?? null;
			const { moved } = await fileSpace.move({
				nodeIds: input.ids,
				targetParentId: targetId,
				actorId: context.user.id,
				actorName: context.user.name,
			});
			for (const node of moved) {
				await writeAudit(context, {
					action: "file.move",
					resourceType: "node",
					resourceId: node.id,
					metadata: { name: node.name, targetId },
				});
			}
			return { moved: moved.length };
		}),

	copy: protectedProcedure
		.input(
			z.object({
				ids: z.array(z.string().min(1)).min(1),
				targetId: parentIdSchema,
			}),
		)
		.handler(async ({ input, context }) => {
			const fileSpace = createFileSpace(context);
			const targetId = input.targetId ?? null;
			const { copied } = await fileSpace.copy({
				nodeIds: input.ids,
				targetParentId: targetId,
				conflict: "suffix",
				actorId: context.user.id,
				actorName: context.user.name,
			});
			for (const node of copied) {
				await writeAudit(context, {
					action: "file.copy",
					resourceType: "node",
					resourceId: node.id,
					metadata: { name: node.name, targetId },
				});
			}
			return { copied: copied.length };
		}),

	delete: protectedProcedure
		.input(z.object({ ids: z.array(z.string().min(1)).min(1) }))
		.handler(async ({ input, context }) => {
			const fileSpace = createFileSpace(context);
			const { trashed } = await fileSpace.moveToTrash({
				nodeIds: input.ids,
				actorId: context.user.id,
				actorName: context.user.name,
			});
			for (const item of trashed) {
				await writeAudit(context, {
					action: "file.delete",
					resourceType: "node",
					resourceId: item.node.id,
					metadata: { name: item.node.name, subtreeSize: item.subtreeSize },
				});
			}
			return { deleted: trashed.length };
		}),

	downloadUrl: protectedProcedure
		.input(z.object({ ids: z.array(z.string().min(1)).min(1) }))
		.handler(async ({ input, context }) => {
			const nodes = [];
			for (const id of input.ids) {
				nodes.push(await getActiveNode(context.db, id));
			}
			if (nodes.length === 1) {
				const node = nodes[0];
				if (!node) throw notFound("文件不存在");
				return {
					url:
						node.type === "folder"
							? `/data/folders/${node.id}/zip`
							: `/data/nodes/${node.id}/download`,
				};
			}
			return {
				url: `/data/download?ids=${encodeURIComponent(input.ids.join(","))}`,
			};
		}),

	touch: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const node = await getActiveNode(context.db, input.id);
			const now = new Date();
			await context.db
				.insert(adminRecentItems)
				.values({
					id: newId("recent"),
					userId: context.user.id,
					nodeId: node.id,
					accessedAt: now,
				})
				.onConflictDoUpdate({
					target: [adminRecentItems.userId, adminRecentItems.nodeId],
					set: { accessedAt: now },
				});
			return { ok: true as const };
		}),
};

export { withSuffix };
