import { and, driveNodes, isNotNull } from "@cloudstorage/db";
import { z } from "zod";

import type { Context } from "../context";
import { createFileSpace } from "../file-space";
import { protectedProcedure } from "../index";
import { writeAudit } from "../lib/audit";
import { getNodeById, nodeRelativePath } from "../lib/nodes";
import { toTrashNode } from "../lib/serialize";

async function listDeletedNodes(context: Pick<Context, "db">) {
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
			const fileSpace = createFileSpace(context);
			const result = await fileSpace.restoreFromTrash({
				nodeIds: input.ids,
				conflict: input.conflict,
				actorId: context.user.id,
				actorName: context.user.name,
			});
			for (const item of result.restored) {
				await writeAudit(context, {
					action: "file.restore",
					resourceType: "node",
					resourceId: item.id,
					metadata: { name: item.name, parentId: item.parentId },
				});
			}
			return {
				restored: result.restored.map((item) => item.id),
				failed: result.failed,
			};
		}),

	deleteForever: protectedProcedure
		.input(z.object({ ids: z.array(z.string().min(1)).min(1) }))
		.handler(async ({ input, context }) => {
			const fileSpace = createFileSpace(context);
			const seen = new Set<string>();
			const targets: Array<{ id: string; name: string }> = [];
			for (const id of input.ids) {
				if (seen.has(id)) continue;
				seen.add(id);
				const node = await getNodeById(context.db, id);
				if (!node?.deletedAt) continue;
				targets.push({ id: node.id, name: node.name });
			}
			await fileSpace.purge({ nodeIds: targets.map((item) => item.id) });
			for (const item of targets) {
				await writeAudit(context, {
					action: "file.delete_forever",
					resourceType: "node",
					resourceId: item.id,
					metadata: { name: item.name },
				});
			}
			return { deleted: targets.length };
		}),

	empty: protectedProcedure.handler(async ({ context }) => {
		const fileSpace = createFileSpace(context);
		const { purgedCount } = await fileSpace.emptyTrash();
		if (purgedCount > 0) {
			await writeAudit(context, {
				action: "file.empty_trash",
				resourceType: "trash",
				metadata: { nodes: purgedCount },
			});
		}
		return { deleted: purgedCount };
	}),
};

export { and };
