import {
	type Database,
	type DriveNodeRow,
	eq,
	type ShareLinkRow,
	shareLinks,
	sql,
} from "@cloudstorage/db";
import {
	passwordFingerprint,
	sha256Hex,
	verifyPasswordHash,
} from "@cloudstorage/storage";

import type { RedisPort } from "./context";
import { badRequest, forbidden, notFound, tooManyRequests } from "./lib/errors";
import { getChildren, getNodeById } from "./lib/nodes";
import {
	checkSharePasswordRateLimit,
	recordSharePasswordFailure,
} from "./lib/rate-limit";
import { type FileNode, toFileNode } from "./lib/serialize";
import {
	buildShareCookie,
	isShareExpired,
	isValidShareCookie,
	readCookie,
	shareCookieName,
} from "./lib/shares";

export type ShareAccessDeps = {
	db: Database;
	redis: RedisPort | null;
	secret: string;
	secureCookie?: boolean;
	now?: () => Date;
};

export type InspectedShare = {
	shareId: string;
	nodeId: string;
	nodeType: "file" | "folder";
	displayName: string;
	size: number;
	mimeType: string | null;
	extension: string | null;
	updatedAt: string;
	requiresPassword: boolean;
	unlocked: boolean;
	expiresAt: string | null;
	expired: boolean;
};

export type UnlockShareResult = {
	ok: true;
	setCookie: string | null;
	cookieName: string | null;
	cookieValue: string | null;
};

export type AuthorizedShareNode = {
	share: ShareLinkRow;
	root: DriveNodeRow;
	node: DriveNodeRow;
};

export type SharedFolderListing = {
	items: FileNode[];
	breadcrumb: { id: string; name: string }[];
	root: FileNode;
};

/**
 * 分享链接实时授权深模块（遵循 ADR-0002 与 ADR-0006）。
 * 控制面（publicSharesRouter）与数据面（data-plane）平行依赖此模块，
 * 每次访问均实时校验链接有效性、解锁态、子树归属，并原子更新访问/下载统计。
 */
export function createShareAccess(deps: ShareAccessDeps) {
	const { db, redis, secret } = deps;
	const defaultSecureCookie = deps.secureCookie ?? false;
	const now = deps.now ?? (() => new Date());

	async function resolveActiveShare(
		token: string,
	): Promise<{ share: ShareLinkRow; node: DriveNodeRow }> {
		const tokenHash = sha256Hex(token);
		const rows = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.tokenHash, tokenHash))
			.limit(1);
		const share = rows[0];
		if (!share || share.revokedAt) {
			throw notFound("分享链接不存在或已失效");
		}
		const node = await getNodeById(db, share.nodeId);
		if (!node || node.deletedAt) {
			throw notFound("分享内容不存在");
		}
		return { share, node };
	}

	function isUnlocked(
		share: ShareLinkRow,
		cookieHeader: string | null | undefined,
		currentTime: Date,
	): boolean {
		if (!share.passwordHash) return true;
		const cookieValue = readCookie(cookieHeader, shareCookieName(share.id));
		return isValidShareCookie({
			shareId: share.id,
			cookieValue,
			secret,
			fingerprint: passwordFingerprint(share.passwordHash),
			now: currentTime,
		});
	}

	function assertValidAndUnlocked(
		share: ShareLinkRow,
		cookieHeader: string | null | undefined,
		currentTime: Date,
	): void {
		if (isShareExpired(share.expiresAt, currentTime)) {
			throw notFound("分享链接已过期");
		}
		if (!isUnlocked(share, cookieHeader, currentTime)) {
			throw forbidden("需要输入分享密码");
		}
	}

	async function assertNodeInShare(
		share: ShareLinkRow,
		root: DriveNodeRow,
		nodeId: string,
	): Promise<DriveNodeRow> {
		if (nodeId === share.nodeId) {
			return root;
		}
		if (root.type !== "folder") {
			throw notFound("分享内容不存在");
		}
		const target = await getNodeById(db, nodeId);
		if (!target || target.deletedAt) {
			throw notFound("分享内容不存在");
		}
		let cursor: string | null = target.parentId;
		let guard = 0;
		while (cursor && guard < 500) {
			if (cursor === share.nodeId) {
				return target;
			}
			const current = await getNodeById(db, cursor);
			if (!current || current.deletedAt) {
				throw notFound("分享内容不存在");
			}
			cursor = current.parentId;
			guard += 1;
		}
		throw notFound("分享内容不存在");
	}

	async function touchShare(
		shareId: string,
		kind: "access" | "download",
		currentTime: Date,
	): Promise<void> {
		await db
			.update(shareLinks)
			.set({
				accessCount: sql`${shareLinks.accessCount} + ${kind === "access" ? 1 : 0}`,
				downloadCount: sql`${shareLinks.downloadCount} + ${kind === "download" ? 1 : 0}`,
				lastAccessedAt: currentTime,
			})
			.where(eq(shareLinks.id, shareId));
	}

	return {
		async inspectShare(input: {
			token: string;
			cookieHeader?: string | null;
		}): Promise<InspectedShare> {
			const currentTime = now();
			const { share, node } = await resolveActiveShare(input.token);
			return {
				shareId: share.id,
				nodeId: node.id,
				nodeType: node.type === "folder" ? "folder" : "file",
				displayName: share.displayName ?? node.name,
				size: Number(node.size ?? 0),
				mimeType: node.mimeType,
				extension: node.extension,
				updatedAt: new Date(node.updatedAt).toISOString(),
				requiresPassword: Boolean(share.passwordHash),
				unlocked: isUnlocked(share, input.cookieHeader, currentTime),
				expiresAt: share.expiresAt ? share.expiresAt.toISOString() : null,
				expired: isShareExpired(share.expiresAt, currentTime),
			};
		},

		async unlockShare(input: {
			token: string;
			password: string;
			ip: string;
			secure?: boolean;
		}): Promise<UnlockShareResult> {
			const currentTime = now();
			const { share } = await resolveActiveShare(input.token);
			if (isShareExpired(share.expiresAt, currentTime)) {
				throw notFound("分享链接已过期");
			}
			if (!share.passwordHash) {
				return {
					ok: true,
					setCookie: null,
					cookieName: null,
					cookieValue: null,
				};
			}

			const limit = await checkSharePasswordRateLimit(
				redis,
				share.id,
				input.ip,
			);
			if (limit.locked) {
				throw tooManyRequests("密码尝试过于频繁，请稍后再试");
			}

			const valid = await verifyPasswordHash(
				input.password,
				share.passwordHash,
			);
			if (!valid) {
				await recordSharePasswordFailure(redis, share.id, input.ip);
				throw forbidden("分享密码不正确");
			}

			const cookie = buildShareCookie({
				shareId: share.id,
				secret,
				fingerprint: passwordFingerprint(share.passwordHash),
				secure: input.secure ?? defaultSecureCookie,
				now: currentTime,
			});
			const rawValue = cookie.value.split(";")[0] ?? "";
			return {
				ok: true,
				setCookie: `${cookie.name}=${cookie.value}`,
				cookieName: cookie.name,
				cookieValue: rawValue,
			};
		},

		async authorizeNodeAccess(input: {
			token: string;
			cookieHeader?: string | null;
			nodeId?: string | null;
			kind: "access" | "download" | "none";
			expectedType?: "file" | "folder";
		}): Promise<AuthorizedShareNode> {
			const currentTime = now();
			const { share, node: root } = await resolveActiveShare(input.token);
			assertValidAndUnlocked(share, input.cookieHeader, currentTime);
			const targetId = input.nodeId || root.id;
			const target = await assertNodeInShare(share, root, targetId);
			if (input.expectedType && target.type !== input.expectedType) {
				throw badRequest(
					input.expectedType === "folder"
						? "该分享不是文件夹"
						: "该节点不是文件",
				);
			}
			if (input.kind !== "none") {
				await touchShare(share.id, input.kind, currentTime);
			}
			return { share, root, node: target };
		},

		async listSharedFolder(input: {
			token: string;
			cookieHeader?: string | null;
			parentId?: string | null;
		}): Promise<SharedFolderListing> {
			const currentTime = now();
			const { share, node: root } = await resolveActiveShare(input.token);
			assertValidAndUnlocked(share, input.cookieHeader, currentTime);

			if (root.type !== "folder") {
				if (input.parentId && input.parentId !== root.id) {
					throw notFound("分享内容不存在");
				}
				await touchShare(share.id, "access", currentTime);
				return {
					items: [toFileNode(root, { isFavorite: false })],
					breadcrumb: [{ id: root.id, name: root.name }],
					root: toFileNode(root, { isFavorite: false }),
				};
			}

			const targetParentId = input.parentId ?? root.id;
			const parent = await assertNodeInShare(share, root, targetParentId);
			if (parent.type !== "folder") {
				throw badRequest("目标不是文件夹");
			}

			const children = await getChildren(db, parent.id);
			const breadcrumb: { id: string; name: string }[] = [];
			let cursor: string | null = parent.id;
			let guard = 0;
			while (cursor && guard < 200) {
				const current = await getNodeById(db, cursor);
				if (!current || current.deletedAt) break;
				breadcrumb.push({ id: current.id, name: current.name });
				if (current.id === root.id) break;
				cursor = current.parentId;
				guard += 1;
			}
			breadcrumb.reverse();

			await touchShare(share.id, "access", currentTime);
			return {
				items: children.map((row) => toFileNode(row, { isFavorite: false })),
				breadcrumb,
				root: toFileNode(root, { isFavorite: false }),
			};
		},
	};
}

export type ShareAccess = ReturnType<typeof createShareAccess>;
