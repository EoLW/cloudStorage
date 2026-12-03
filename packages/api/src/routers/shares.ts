import { and, driveNodes, eq, isNull, shareLinks } from "@cloudstorage/db";
import {
	hashPassword,
	passwordFingerprint,
	randomToken,
	sha256Hex,
	verifyPasswordHash,
} from "@cloudstorage/storage";
import { z } from "zod";

import type { Context } from "../context";
import { protectedProcedure, publicProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import {
	badRequest,
	forbidden,
	notFound,
	tooManyRequests,
} from "../lib/errors";
import { getActiveNode, getChildren, getNodeById } from "../lib/nodes";
import {
	checkSharePasswordRateLimit,
	recordSharePasswordFailure,
} from "../lib/rate-limit";
import { toFileNode, toShareInfo } from "../lib/serialize";
import {
	buildShareCookie,
	isShareExpired,
	isValidShareCookie,
	readCookie,
	resolveShareExpiry,
	type ShareExpiryInput,
	shareCookieName,
} from "../lib/shares";

const expiresInSchema = z.union([
	z.enum(["30m", "today", "7d", "30d", "forever"]),
	z.number().positive(),
]);

const passwordSchema = z.string().min(8, "分享密码至少需要 8 个字符").max(256);

export type ShareWithNode = {
	share: typeof shareLinks.$inferSelect;
	node: typeof driveNodes.$inferSelect;
};

export async function resolveShareByToken(
	context: Context,
	token: string,
): Promise<ShareWithNode> {
	const tokenHash = sha256Hex(token);
	const rows = await context.db
		.select()
		.from(shareLinks)
		.where(eq(shareLinks.tokenHash, tokenHash))
		.limit(1);
	const share = rows[0];
	if (!share || share.revokedAt) throw notFound("分享链接不存在或已失效");
	const node = await getNodeById(context.db, share.nodeId);
	if (!node || node.deletedAt) throw notFound("分享内容不存在");
	return { share, node };
}

export function shareUnlocked(
	context: Context,
	share: typeof shareLinks.$inferSelect,
): boolean {
	if (!share.passwordHash) return true;
	const cookieValue = readCookie(
		context.requestHeaders.get("cookie"),
		shareCookieName(share.id),
	);
	return isValidShareCookie({
		shareId: share.id,
		cookieValue,
		secret: context.env.BETTER_AUTH_SECRET,
		fingerprint: passwordFingerprint(share.passwordHash),
	});
}

export async function assertShareUnlocked(
	context: Context,
	share: typeof shareLinks.$inferSelect,
): Promise<void> {
	if (isShareExpired(share.expiresAt)) throw notFound("分享链接已过期");
	if (!shareUnlocked(context, share)) throw forbidden("需要输入分享密码");
}

export async function assertNodeInShare(
	context: Context,
	share: typeof shareLinks.$inferSelect,
	nodeId: string,
): Promise<typeof driveNodes.$inferSelect> {
	if (share.nodeId === nodeId) {
		const root = await getNodeById(context.db, nodeId);
		if (!root || root.deletedAt) throw notFound("分享内容不存在");
		return root;
	}
	let cursor: string | null = nodeId;
	let guard = 0;
	while (cursor && guard < 500) {
		const node = await getNodeById(context.db, cursor);
		if (!node || node.deletedAt) throw notFound("分享内容不存在");
		if (node.parentId === share.nodeId) return node;
		cursor = node.parentId;
		guard += 1;
	}
	throw notFound("分享内容不存在");
}

export function shareUrl(context: Pick<Context, "env">, token: string): string {
	return `${context.env.APP_URL.replace(/\/$/, "")}/s/${token}`;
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
				url: shareUrl(context, token),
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
				url: shareUrl(context, token),
			};
		}),
};

export const publicSharesRouter = {
	info: publicProcedure
		.input(z.object({ token: z.string().min(10) }))
		.handler(async ({ input, context }) => {
			const { share, node } = await resolveShareByToken(context, input.token);
			return {
				nodeId: node.id,
				nodeType:
					node.type === "folder" ? ("folder" as const) : ("file" as const),
				displayName: share.displayName ?? node.name,
				size: Number(node.size ?? 0),
				mimeType: node.mimeType,
				extension: node.extension,
				updatedAt: new Date(node.updatedAt).toISOString(),
				requiresPassword: Boolean(share.passwordHash),
				unlocked: shareUnlocked(context, share),
				expiresAt: share.expiresAt ? share.expiresAt.toISOString() : null,
				expired: isShareExpired(share.expiresAt),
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
			const { share } = await resolveShareByToken(context, input.token);
			if (isShareExpired(share.expiresAt)) throw notFound("分享链接已过期");
			if (!share.passwordHash) return { ok: true as const };

			const limit = await checkSharePasswordRateLimit(
				context.redis,
				share.id,
				context.ip,
			);
			if (limit.locked) throw tooManyRequests("密码尝试过于频繁，请稍后再试");

			const valid = await verifyPasswordHash(
				input.password,
				share.passwordHash,
			);
			if (!valid) {
				await recordSharePasswordFailure(context.redis, share.id, context.ip);
				throw forbidden("分享密码不正确");
			}
			if (!shareUnlocked(context, share)) {
				const cookie = buildShareCookie({
					shareId: share.id,
					secret: context.env.BETTER_AUTH_SECRET,
					fingerprint: passwordFingerprint(share.passwordHash),
					secure: context.env.NODE_ENV === "production",
				});
				context.setCookie(`${cookie.name}=${cookie.value}`);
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
			const { share, node } = await resolveShareByToken(context, input.token);
			if (isShareExpired(share.expiresAt)) throw notFound("分享链接已过期");
			await assertShareUnlocked(context, share);
			if (node.type !== "folder") {
				return {
					items: [toFileNode(node, { isFavorite: false })],
					breadcrumb: [{ id: node.id, name: node.name }],
					root: toFileNode(node, { isFavorite: false }),
				};
			}
			const parentId = input.parentId ?? node.id;
			const parent = await assertNodeInShare(context, share, parentId);
			if (parent.type !== "folder") throw badRequest("目标不是文件夹");
			const children = await getChildren(context.db, parent.id);
			const breadcrumb = [];
			let cursor: string | null = parent.id;
			let guard = 0;
			while (cursor && guard < 200) {
				const current = await getNodeById(context.db, cursor);
				if (!current) break;
				breadcrumb.push({ id: current.id, name: current.name });
				if (current.id === node.id) break;
				cursor = current.parentId;
				guard += 1;
			}
			breadcrumb.reverse();
			return {
				items: children.map((row) => toFileNode(row, { isFavorite: false })),
				breadcrumb,
				root: toFileNode(node, { isFavorite: false }),
			};
		}),

	downloadUrl: publicProcedure
		.input(z.object({ token: z.string().min(10), nodeId: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const { share } = await resolveShareByToken(context, input.token);
			if (isShareExpired(share.expiresAt)) throw notFound("分享链接已过期");
			await assertShareUnlocked(context, share);
			const node = await assertNodeInShare(context, share, input.nodeId);
			const url =
				node.type === "folder"
					? `/data/shares/${encodeURIComponent(input.token)}/zip?nodeId=${encodeURIComponent(node.id)}`
					: `/data/shares/${encodeURIComponent(input.token)}/nodes/${encodeURIComponent(node.id)}/download`;
			return { url };
		}),
};

export { and, isNull };
