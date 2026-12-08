import { normalizeCookieSecure } from "@cloudstorage/auth";
import { and, driveNodes, eq, isNull, shareLinks } from "@cloudstorage/db";
import {
	hashPassword,
	passwordFingerprint,
	randomToken,
	sha256Hex,
} from "@cloudstorage/storage";
import { z } from "zod";

import type { Context } from "../context";
import { protectedProcedure, publicProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import { badRequest, notFound } from "../lib/errors";
import { getActiveNode, getNodeById } from "../lib/nodes";
import { toShareInfo } from "../lib/serialize";
import { resolveShareExpiry, type ShareExpiryInput } from "../lib/shares";
import { createShareAccess } from "../share-access";

const expiresInSchema = z.union([
	z.enum(["30m", "today", "7d", "30d", "forever"]),
	z.number().positive(),
]);

const passwordSchema = z.string().min(8, "分享密码至少需要 8 个字符").max(256);

function shareAccessFor(context: Context) {
	return createShareAccess({
		db: context.db,
		redis: context.redis,
		secret: context.env.BETTER_AUTH_SECRET,
		secureCookie:
			context.requestSecure ??
			normalizeCookieSecure(context.env.COOKIE_SECURE) === "true",
		now: context.now,
	});
}

export function shareUrl(token: string): string {
	return `/s/${token}`;
}

export const sharesRouter = {
	create: protectedProcedure
		.input(
			z.object({
				nodeId: z.string().min(1),
				password: passwordSchema.nullable().optional(),
				expiresIn: expiresInSchema,
				displayName: z.string().max(255).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const node = await getActiveNode(context.db, input.nodeId);
			const token = randomToken(32);
			const passwordHash = input.password
				? await hashPassword(input.password)
				: null;
			const expiresAt = resolveShareExpiry(input.expiresIn as ShareExpiryInput);
			const now = new Date();
			const id = newId("share");
			await context.db.insert(shareLinks).values({
				id,
				nodeId: node.id,
				tokenHash: sha256Hex(token),
				passwordHash,
				passwordFingerprint: passwordFingerprint(passwordHash),
				displayName: input.displayName ?? null,
				expiresAt,
				createdById: context.user.id,
				createdByName: context.user.name,
				createdAt: now,
				updatedAt: now,
			});
			await writeAudit(context, {
				action: "share.create",
				resourceType: "share",
				resourceId: id,
				metadata: {
					nodeId: node.id,
					hasPassword: Boolean(passwordHash),
					expiresAt,
				},
			});
			const rows = await context.db
				.select()
				.from(shareLinks)
				.where(eq(shareLinks.id, id))
				.limit(1);
			const share = rows[0];
			if (!share) throw notFound("分享创建失败");
			return {
				share: toShareInfo(share, node),
				token,
				url: shareUrl(token),
			};
		}),

	list: protectedProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.select({ share: shareLinks, node: driveNodes })
			.from(shareLinks)
			.innerJoin(driveNodes, eq(shareLinks.nodeId, driveNodes.id));
		return {
			items: rows.map((row) => toShareInfo(row.share, row.node)),
		};
	}),

	update: protectedProcedure
		.input(
			z.object({
				id: z.string().min(1),
				expiresIn: expiresInSchema.optional(),
				password: z.string().min(8).max(256).nullable().optional(),
				displayName: z.string().max(255).nullable().optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(shareLinks)
				.where(eq(shareLinks.id, input.id))
				.limit(1);
			const share = rows[0];
			if (!share) throw notFound("分享不存在");
			const node = await getNodeById(context.db, share.nodeId);
			if (!node) throw notFound("分享内容不存在");
			const update: Partial<typeof shareLinks.$inferInsert> = {
				updatedAt: new Date(),
			};
			if (input.expiresIn !== undefined) {
				update.expiresAt = resolveShareExpiry(
					input.expiresIn as ShareExpiryInput,
				);
				update.revokedAt = null;
			}
			if (input.password !== undefined) {
				const passwordHash = input.password
					? await hashPassword(input.password)
					: null;
				update.passwordHash = passwordHash;
				update.passwordFingerprint = passwordFingerprint(passwordHash);
			}
			if (input.displayName !== undefined)
				update.displayName = input.displayName;
			await context.db
				.update(shareLinks)
				.set(update)
				.where(eq(shareLinks.id, share.id));
			await writeAudit(context, {
				action: "share.update",
				resourceType: "share",
				resourceId: share.id,
				metadata: {
					expiresIn: input.expiresIn,
					passwordChanged: input.password !== undefined,
					displayName: input.displayName,
				},
			});
			const updatedRows = await context.db
				.select()
				.from(shareLinks)
				.where(eq(shareLinks.id, share.id))
				.limit(1);
			return { share: toShareInfo(updatedRows[0] ?? share, node) };
		}),

	revoke: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(shareLinks)
				.where(eq(shareLinks.id, input.id))
				.limit(1);
			if (!rows[0]) throw notFound("分享不存在");
			await context.db
				.update(shareLinks)
				.set({ revokedAt: new Date(), updatedAt: new Date() })
				.where(eq(shareLinks.id, input.id));
			await writeAudit(context, {
				action: "share.revoke",
				resourceType: "share",
				resourceId: input.id,
			});
			return { ok: true as const };
		}),

	purge: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(shareLinks)
				.where(eq(shareLinks.id, input.id))
				.limit(1);
			const share = rows[0];
			if (!share) throw notFound("分享不存在");
			// 撤销是软删除，记录保留用于统计与追溯；只有已撤销的记录允许清理。
			if (!share.revokedAt) throw badRequest("请先撤销分享，再删除记录");
			await context.db.delete(shareLinks).where(eq(shareLinks.id, share.id));
			await writeAudit(context, {
				action: "share.purge",
				resourceType: "share",
				resourceId: share.id,
				metadata: {
					nodeId: share.nodeId,
					accessCount: share.accessCount,
					downloadCount: share.downloadCount,
				},
			});
			return { ok: true as const };
		}),

	rotateToken: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(shareLinks)
				.where(eq(shareLinks.id, input.id))
				.limit(1);
			const share = rows[0];
			if (!share) throw notFound("分享不存在");
			if (share.revokedAt) throw badRequest("分享已撤销，请重新创建分享");
			const node = await getNodeById(context.db, share.nodeId);
			if (!node) throw notFound("分享内容不存在");
			const token = randomToken(32);
			await context.db
				.update(shareLinks)
				.set({
					tokenHash: sha256Hex(token),
					updatedAt: new Date(),
					expiresAt: share.expiresAt,
				})
				.where(eq(shareLinks.id, share.id));
			await writeAudit(context, {
				action: "share.update",
				resourceType: "share",
				resourceId: share.id,
				metadata: { rotated: true },
			});
			return {
				share: toShareInfo({ ...share, tokenHash: sha256Hex(token) }, node),
				token,
				url: shareUrl(token),
			};
		}),
};

export const publicSharesRouter = {
	info: publicProcedure
		.input(z.object({ token: z.string().min(10) }))
		.handler(async ({ input, context }) => {
			const info = await shareAccessFor(context).inspectShare({
				token: input.token,
				cookieHeader: context.requestHeaders.get("cookie"),
			});
			return {
				nodeId: info.nodeId,
				nodeType: info.nodeType,
				displayName: info.displayName,
				size: info.size,
				mimeType: info.mimeType,
				extension: info.extension,
				updatedAt: info.updatedAt,
				requiresPassword: info.requiresPassword,
				unlocked: info.unlocked,
				expiresAt: info.expiresAt,
				expired: info.expired,
			};
		}),

	unlock: publicProcedure
		.input(
			z.object({
				token: z.string().min(10),
				password: z.string().min(1).max(256),
			}),
		)
		.handler(async ({ input, context }) => {
			const result = await shareAccessFor(context).unlockShare({
				token: input.token,
				password: input.password,
				ip: context.ip,
			});
			if (result.setCookie) {
				context.setCookie(result.setCookie);
			}
			return { ok: true as const };
		}),

	list: publicProcedure
		.input(
			z.object({
				token: z.string().min(10),
				parentId: z.string().nullable().optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			return shareAccessFor(context).listSharedFolder({
				token: input.token,
				cookieHeader: context.requestHeaders.get("cookie"),
				parentId: input.parentId,
			});
		}),

	downloadUrl: publicProcedure
		.input(z.object({ token: z.string().min(10), nodeId: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const { node } = await shareAccessFor(context).authorizeNodeAccess({
				token: input.token,
				cookieHeader: context.requestHeaders.get("cookie"),
				nodeId: input.nodeId,
				kind: "none",
			});
			const url =
				node.type === "folder"
					? `/data/shares/${encodeURIComponent(input.token)}/zip?nodeId=${encodeURIComponent(node.id)}`
					: `/data/shares/${encodeURIComponent(input.token)}/nodes/${encodeURIComponent(node.id)}/download`;
			return { url };
		}),
};

export { and, isNull };
