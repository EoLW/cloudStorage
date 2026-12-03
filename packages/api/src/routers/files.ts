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
import { generateObjectKey, sha256Hex } from "@cloudstorage/storage";
import { z } from "zod";
import type { Context } from "../context";
import { protectedProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import { badRequest, conflict, notFound } from "../lib/errors";
import {
	appendUniqueSuffix,
	extensionOf,
	guessMimeType,
	validateNodeName,
	withSuffix,
} from "../lib/names";
import {
	assertNotDescendant,
	buildBreadcrumb,
	collectSubtreeIds,
	getActiveNode,
	getChildren,
	getDefaultConnection,
	getFolder,
	getNodeById,
	sortNodes,
} from "../lib/nodes";
import {
	adapterForConnection,
	assertWritable,
	getConnection,
	revokeSharesForNodes,
} from "../lib/objects";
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

async function assertNoSibling(
	context: Context,
	parentId: string | null,
	normalized: string,
	excludeId?: string,
) {
	const siblings = await getChildren(context.db, parentId);
	const clash = siblings.find(
		(row) => row.id !== excludeId && row.nameNormalized === normalized,
	);
	if (clash) throw conflict("同一文件夹内已存在同名文件或文件夹");
}

async function createStoredNode(
	context: Context,
	input: {
		parentId: string | null;
		name: string;
		normalized: string;
		content: Buffer;
		mimeType?: string | null;
	},
) {
	await assertWritable(context);
	await assertNoSibling(context, input.parentId, input.normalized);
	if (input.parentId) await getFolder(context.db, input.parentId);
	const connection = await getDefaultConnection(context.db);
	if (!connection) throw notFound("尚未配置默认存储连接");
	const adapter = adapterForConnection(context, connection);
	const extension = extensionOf(input.name);
	const objectKey = generateObjectKey(extension);
	const checksum = sha256Hex(input.content);
	await adapter.putObject(objectKey, input.content, {
		contentType: input.mimeType ?? null,
		contentLength: input.content.length,
	});
	const nodeId = newId("node");
	const now = new Date();
	try {
		await context.db.transaction(async (tx) => {
			await tx.insert(driveNodes).values({
				id: nodeId,
				parentId: input.parentId,
				parentKey: input.parentId ?? "root",
				name: input.name,
				nameNormalized: input.normalized,
				type: "file",
				size: input.content.length,
				mimeType: input.mimeType ?? guessMimeType(input.name),
				extension,
				checksum,
				createdById: context.user?.id ?? null,
				createdByName: context.user?.name ?? null,
				updatedById: context.user?.id ?? null,
				updatedByName: context.user?.name ?? null,
				createdAt: now,
				updatedAt: now,
			});
			await tx.insert(objectPlacements).values({
				id: newId("plc"),
				nodeId,
				connectionId: connection.id,
				objectKey,
				size: input.content.length,
				checksum,
				status: "active",
				createdAt: now,
				updatedAt: now,
			});
		});
	} catch (error) {
		await adapter.deleteObject(objectKey).catch(() => undefined);
		throw error;
	}
	const created = await getNodeById(context.db, nodeId);
	if (!created) throw notFound("文件创建失败");
	return created;
}

async function copyNodeRecursive(
	context: Context,
	sourceId: string,
	targetParentId: string | null,
	nameOverride: string | null,
): Promise<string> {
	const source = await getActiveNode(context.db, sourceId);
	const displayName = nameOverride ?? source.name;
	const normalized = validateNodeName(displayName).normalized;
	const nodeId = newId("node");
	const now = new Date();
	await context.db.insert(driveNodes).values({
		id: nodeId,
		parentId: targetParentId,
		parentKey: targetParentId ?? "root",
		name: displayName,
		nameNormalized: normalized,
		type: source.type,
		size: Number(source.size),
		mimeType: source.mimeType,
		extension: source.extension,
		checksum: source.checksum,
		createdById: context.user?.id ?? null,
		createdByName: context.user?.name ?? null,
		updatedById: context.user?.id ?? null,
		updatedByName: context.user?.name ?? null,
		createdAt: now,
		updatedAt: now,
	});

	if (source.type === "file") {
		const placements = await context.db
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, sourceId),
					eq(objectPlacements.status, "active"),
				),
			);
		for (const placement of placements) {
			const connection = await getConnection(
				context.db,
				placement.connectionId,
			);
			if (!connection) continue;
			const adapter = adapterForConnection(context, connection);
			const newKey = generateObjectKey(source.extension);
			try {
				await adapter.copyObject(placement.objectKey, newKey);
				await context.db.insert(objectPlacements).values({
					id: newId("plc"),
					nodeId,
					connectionId: placement.connectionId,
					objectKey: newKey,
					size: Number(placement.size),
					checksum: placement.checksum,
					status: "active",
					createdAt: now,
					updatedAt: now,
				});
			} catch {
				// 单个物理副本复制失败不影响逻辑节点；后续可通过同步补全。
			}
		}
	} else {
		const children = await getChildren(context.db, sourceId);
		const existing = new Set<string>();
		for (const child of children) {
			const childName = appendUniqueSuffix(child.name, existing);
			existing.add(validateNodeName(childName).normalized);
			await copyNodeRecursive(context, child.id, nodeId, childName);
		}
	}
	return nodeId;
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
			await assertWritable(context);
			const { name, normalized } = validateNodeName(input.name);
			const parentId = input.parentId ?? null;
			if (parentId) await getFolder(context.db, parentId);
			await assertNoSibling(context, parentId, normalized);
			const now = new Date();
			const id = newId("node");
			await context.db.insert(driveNodes).values({
				id,
				parentId,
				parentKey: parentId ?? "root",
				name,
				nameNormalized: normalized,
				type: "folder",
				size: 0,
				createdById: context.user.id,
				createdByName: context.user.name,
				updatedById: context.user.id,
				updatedByName: context.user.name,
				createdAt: now,
				updatedAt: now,
			});
			await writeAudit(context, {
				action: "file.create_folder",
				resourceType: "node",
				resourceId: id,
				metadata: { name, parentId },
			});
			const created = await getNodeById(context.db, id);
			if (!created) throw notFound("文件夹创建失败");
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
			const { name, normalized } = validateNodeName(input.name);
			const created = await createStoredNode(context, {
				parentId: input.parentId ?? null,
				name,
				normalized,
				content: Buffer.from(input.content, "utf8"),
				mimeType: guessMimeType(name),
			});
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
			await assertWritable(context);
			const node = await getActiveNode(context.db, input.id);
			const { name, normalized } = validateNodeName(input.name);
			await assertNoSibling(context, node.parentId, normalized, node.id);
			await context.db
				.update(driveNodes)
				.set({
					name,
					nameNormalized: normalized,
					extension: extensionOf(name),
					updatedById: context.user.id,
					updatedByName: context.user.name,
					updatedAt: new Date(),
				})
				.where(eq(driveNodes.id, node.id));
			await writeAudit(context, {
				action: "file.rename",
				resourceType: "node",
				resourceId: node.id,
				metadata: { from: node.name, to: name },
			});
			const updated = await getNodeById(context.db, node.id);
			if (!updated) throw notFound("文件不存在");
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
			await assertWritable(context);
			const targetId = input.targetId ?? null;
			if (targetId) await getFolder(context.db, targetId);
			let moved = 0;
			for (const id of input.ids) {
				const node = await getActiveNode(context.db, id);
				if (node.id === targetId) throw badRequest("不能把文件夹移动到自身");
				await assertNotDescendant(context.db, id, targetId);
				const siblings = await getChildren(context.db, targetId);
				const clash = siblings.find(
					(row) => row.nameNormalized === node.nameNormalized,
				);
				if (clash) throw conflict(`目标文件夹中已存在同名项目：${node.name}`);
				await context.db
					.update(driveNodes)
					.set({
						parentId: targetId,
						parentKey: targetId ?? "root",
						updatedById: context.user.id,
						updatedByName: context.user.name,
						updatedAt: new Date(),
					})
					.where(eq(driveNodes.id, id));
				moved += 1;
				await writeAudit(context, {
					action: "file.move",
					resourceType: "node",
					resourceId: id,
					metadata: { name: node.name, targetId },
				});
			}
			return { moved };
		}),

	copy: protectedProcedure
		.input(
			z.object({
				ids: z.array(z.string().min(1)).min(1),
				targetId: parentIdSchema,
			}),
		)
		.handler(async ({ input, context }) => {
			await assertWritable(context);
			const targetId = input.targetId ?? null;
			if (targetId) await getFolder(context.db, targetId);
			const existing = new Set(
				(await getChildren(context.db, targetId)).map(
					(row) => row.nameNormalized,
				),
			);
			let copied = 0;
			for (const id of input.ids) {
				const node = await getActiveNode(context.db, id);
				await assertNotDescendant(context.db, id, targetId);
				const newName = appendUniqueSuffix(node.name, existing);
				existing.add(validateNodeName(newName).normalized);
				await copyNodeRecursive(context, id, targetId, newName);
				copied += 1;
				await writeAudit(context, {
					action: "file.copy",
					resourceType: "node",
					resourceId: id,
					metadata: { name: node.name, targetId },
				});
			}
			return { copied };
		}),

	delete: protectedProcedure
		.input(z.object({ ids: z.array(z.string().min(1)).min(1) }))
		.handler(async ({ input, context }) => {
			await assertWritable(context);
			const batchId = newId("trash");
			const now = new Date();
			let deleted = 0;
			for (const id of input.ids) {
				const node = await getNodeById(context.db, id);
				if (!node || node.deletedAt) continue;
				const subtree = await collectSubtreeIds(context.db, [id]);
				await context.db
					.update(driveNodes)
					.set({
						deletedAt: now,
						trashBatchId: batchId,
						originalParentId: node.parentId,
						updatedAt: now,
					})
					.where(inArray(driveNodes.id, subtree));
				await revokeSharesForNodes(context.db, subtree);
				deleted += 1;
				await writeAudit(context, {
					action: "file.delete",
					resourceType: "node",
					resourceId: id,
					metadata: { name: node.name, subtreeSize: subtree.length },
				});
			}
			return { deleted };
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
