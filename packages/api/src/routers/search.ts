import {
	adminFavorites,
	adminRecentItems,
	and,
	desc,
	driveNodes,
	eq,
	inArray,
	isNotNull,
	isNull,
} from "@cloudstorage/db";
import { z } from "zod";

import type { Context } from "../context";
import { protectedProcedure } from "../index";
import { newId } from "../lib/audit";
import { notFound } from "../lib/errors";
import { getActiveNode } from "../lib/nodes";
import { toFileNode } from "../lib/serialize";

async function favoriteSet(context: Context, ids: string[]) {
	if (!ids.length) return new Set<string>();
	const rows = await context.db
		.select({ nodeId: adminFavorites.nodeId })
		.from(adminFavorites)
		.where(
			and(
				eq(adminFavorites.userId, context.user?.id ?? ""),
				inArray(adminFavorites.nodeId, ids),
			),
		);
	return new Set(rows.map((row) => row.nodeId));
}

async function pathByNode(
	rows: { id: string; parentId: string | null; name: string }[],
) {
	const byId = new Map(rows.map((row) => [row.id, row]));
	const cache = new Map<string, string>();
	const resolve = (id: string, depth = 0): string => {
		const cached = cache.get(id);
		if (cached) return cached;
		const node = byId.get(id);
		if (!node || depth > 200) return "";
		const path = node.parentId
			? `${resolve(node.parentId, depth + 1)}/${node.name}`
			: node.name;
		cache.set(id, path);
		return path;
	};
	for (const row of rows) resolve(row.id);
	return cache;
}

export const searchRouter = {
	query: protectedProcedure
		.input(
			z.object({
				q: z.string().max(500),
				scope: z.enum(["all", "trash"]).optional(),
				type: z.enum(["all", "file", "folder"]).optional(),
				sort: z.enum(["name", "size", "createdAt", "updatedAt"]).optional(),
				direction: z.enum(["asc", "desc"]).optional(),
				limit: z.number().int().min(1).max(500).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const scope = input.scope ?? "all";
			const rows = await context.db
				.select()
				.from(driveNodes)
				.where(
					scope === "trash"
						? isNotNull(driveNodes.deletedAt)
						: isNull(driveNodes.deletedAt),
				);
			const query = input.q.trim().toLowerCase();
			const paths = await pathByNode(rows);
			let matches = rows.filter((row) => {
				if (input.type && input.type !== "all" && row.type !== input.type)
					return false;
				if (!query) return true;
				const path = paths.get(row.id) ?? row.name;
				return (
					row.name.toLowerCase().includes(query) ||
					path.toLowerCase().includes(query)
				);
			});
			const sort = input.sort ?? "name";
			const direction = input.direction ?? "asc";
			const factor = direction === "asc" ? 1 : -1;
			matches = matches.toSorted((a, b) => {
				if (sort === "size") return (Number(a.size) - Number(b.size)) * factor;
				if (sort === "createdAt")
					return (a.createdAt.getTime() - b.createdAt.getTime()) * factor;
				if (sort === "updatedAt")
					return (a.updatedAt.getTime() - b.updatedAt.getTime()) * factor;
				return a.name.localeCompare(b.name, "zh-Hans-CN") * factor;
			});
			const limit = input.limit ?? 100;
			const items = matches.slice(0, limit);
			const favorites = await favoriteSet(
				context,
				items.map((row) => row.id),
			);
			return {
				items: items.map((row) =>
					toFileNode(row, { isFavorite: favorites.has(row.id) }),
				),
				total: matches.length,
				nextCursor: null,
			};
		}),
};

export const recentRouter = {
	list: protectedProcedure
		.input(
			z
				.object({ limit: z.number().int().min(1).max(100).optional() })
				.optional(),
		)
		.handler(async ({ input, context }) => {
			const limit = input?.limit ?? 30;
			const rows = await context.db
				.select({ node: driveNodes, accessedAt: adminRecentItems.accessedAt })
				.from(adminRecentItems)
				.innerJoin(driveNodes, eq(adminRecentItems.nodeId, driveNodes.id))
				.where(
					and(
						eq(adminRecentItems.userId, context.user.id),
						isNull(driveNodes.deletedAt),
					),
				)
				.orderBy(desc(adminRecentItems.accessedAt))
				.limit(limit);
			const favorites = await favoriteSet(
				context,
				rows.map((row) => row.node.id),
			);
			return {
				items: rows.map((row) =>
					toFileNode(row.node, { isFavorite: favorites.has(row.node.id) }),
				),
			};
		}),
};

export const favoritesRouter = {
	list: protectedProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.select({ node: driveNodes })
			.from(adminFavorites)
			.innerJoin(driveNodes, eq(adminFavorites.nodeId, driveNodes.id))
			.where(
				and(
					eq(adminFavorites.userId, context.user.id),
					isNull(driveNodes.deletedAt),
				),
			)
			.orderBy(desc(adminFavorites.createdAt));
		return {
			items: rows.map((row) => toFileNode(row.node, { isFavorite: true })),
		};
	}),

	toggle: protectedProcedure
		.input(z.object({ nodeId: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const node = await getActiveNode(context.db, input.nodeId);
			const existing = await context.db
				.select({ id: adminFavorites.id })
				.from(adminFavorites)
				.where(
					and(
						eq(adminFavorites.userId, context.user.id),
						eq(adminFavorites.nodeId, node.id),
					),
				)
				.limit(1);
			if (existing.length) {
				await context.db
					.delete(adminFavorites)
					.where(eq(adminFavorites.id, existing[0]?.id ?? ""));
				return { isFavorite: false };
			}
			await context.db.insert(adminFavorites).values({
				id: newId("fav"),
				userId: context.user.id,
				nodeId: node.id,
				createdAt: new Date(),
			});
			return { isFavorite: true };
		}),
};

export { notFound };
