import { and, driveNodes, eq, inArray, isNotNull } from "@cloudstorage/db";
import { z } from "zod";

import { protectedProcedure } from "../index";
import { writeAudit } from "../lib/audit";
import { appendUniqueSuffix, validateNodeName } from "../lib/names";
import {
	collectSubtreeIds,
	getChildren,
	getFolder,
	getNodeById,
	nodeRelativePath,
} from "../lib/nodes";
import { assertWritable } from "../lib/objects";
import { toTrashNode } from "../lib/serialize";
import { purgeNodes } from "../lib/trash";

async function listDeletedNodes(context: {
	db: Parameters<typeof purgeNodes>[0]["db"];
}) {
	return context.db
		.select()
		.from(driveNodes)
		.where(isNotNull(driveNodes.deletedAt));
}

export const trashRouter = {
	list: protectedProcedure
		.input(
			z.object({
				query: z.string().optional(),
				sort: z.enum(["name", "deletedAt", "size"]).optional(),
				direction: z.enum(["asc", "desc"]).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const deleted = await listDeletedNodes(context);
			const deletedIds = new Set(deleted.map((row) => row.id));
			let rows = deleted;
			if (input.query?.trim()) {
				const query = input.query.trim().toLowerCase();
				const matched = [];
				for (const row of rows) {
					const path = await nodeRelativePath(context.db, row.id);
					if (
						row.name.toLowerCase().includes(query) ||
						path.toLowerCase().includes(query)
					) {
						matched.push(row);
					}
				}
				rows = matched;
			}
			const roots = rows.filter(
				(row) => !row.parentId || !deletedIds.has(row.parentId),
			);
			const sort = input.sort ?? "deletedAt";
			const direction = input.direction ?? "desc";
			const factor = direction === "asc" ? 1 : -1;
			const sorted = roots.toSorted((a, b) => {
				if (sort === "name")
					return a.name.localeCompare(b.name, "zh-Hans-CN") * factor;
				if (sort === "size") return (Number(a.size) - Number(b.size)) * factor;
				return (
					((a.deletedAt?.getTime() ?? 0) - (b.deletedAt?.getTime() ?? 0)) *
					factor
				);
			});
			return { items: sorted.map(toTrashNode) };
		}),

	restore: protectedProcedure
		.input(
			z.object({
				ids: z.array(z.string().min(1)).min(1),
				conflict: z.enum(["suffix", "cancel"]).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			await assertWritable(context);
			const restored: string[] = [];
			const failed: { id: string; reason: string }[] = [];
			for (const id of input.ids) {
				const node = await getNodeById(context.db, id);
				if (!node || !node.deletedAt) {
					failed.push({ id, reason: "项目不在回收站中" });
					continue;
				}
				try {
					let parentId = node.originalParentId ?? node.parentId ?? null;
					if (parentId) {
						const parent = await getNodeById(context.db, parentId);
						if (!parent || parent.deletedAt) parentId = null;
						else await getFolder(context.db, parentId);
					}
					const siblings = await getChildren(context.db, parentId);
					const clash = siblings.some(
						(row) => row.nameNormalized === node.nameNormalized,
					);
					let name = node.name;
					if (clash) {
						if (input.conflict !== "suffix") {
							failed.push({ id, reason: "目标目录存在同名项目" });
							continue;
						}
						const existing = new Set(siblings.map((row) => row.nameNormalized));
						name = appendUniqueSuffix(node.name, existing);
					}
					const { normalized } = validateNodeName(name);
					const subtree = await collectSubtreeIds(context.db, [id]);
					await context.db
						.update(driveNodes)
						.set({
							deletedAt: null,
							trashBatchId: null,
							originalParentId: null,
							parentId,
							parentKey: parentId ?? "root",
							name,
							nameNormalized: normalized,
							updatedAt: new Date(),
						})
						.where(eq(driveNodes.id, id));
					const descendants = subtree.filter((value) => value !== id);
					if (descendants.length) {
						await context.db
							.update(driveNodes)
							.set({
								deletedAt: null,
								trashBatchId: null,
								originalParentId: null,
							})
							.where(inArray(driveNodes.id, descendants));
					}
					restored.push(id);
					await writeAudit(context, {
						action: "file.restore",
						resourceType: "node",
						resourceId: id,
						metadata: { name, parentId },
					});
				} catch (error) {
					failed.push({ id, reason: (error as Error).message });
				}
			}
			return { restored, failed };
		}),

	deleteForever: protectedProcedure
		.input(z.object({ ids: z.array(z.string().min(1)).min(1) }))
		.handler(async ({ input, context }) => {
			let deleted = 0;
			for (const id of input.ids) {
				const node = await getNodeById(context.db, id);
				if (!node || !node.deletedAt) continue;
				await purgeNodes(context, [id]);
				deleted += 1;
				await writeAudit(context, {
					action: "file.delete_forever",
					resourceType: "node",
					resourceId: id,
					metadata: { name: node.name },
				});
			}
			return { deleted };
		}),

	empty: protectedProcedure.handler(async ({ context }) => {
		const rows = await listDeletedNodes(context);
		if (!rows.length) return { deleted: 0 };
		const deletedIds = new Set(rows.map((row) => row.id));
		const rootIds = rows
			.filter((row) => !row.parentId || !deletedIds.has(row.parentId))
			.map((row) => row.id);
		const total = await purgeNodes(context, rootIds);
		await writeAudit(context, {
			action: "file.empty_trash",
			resourceType: "trash",
			metadata: { nodes: total },
		});
		return { deleted: total };
	}),
};

export { and };
