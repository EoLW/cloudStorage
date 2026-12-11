import "../src/load-env";

import type { RedisPort } from "@cloudstorage/api/context";
import { createShareAccess } from "@cloudstorage/api/share-access";
import {
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	shareLinks,
} from "@cloudstorage/db";
import {
	hashPassword,
	passwordFingerprint,
	randomToken,
	sha256Hex,
} from "@cloudstorage/storage";
import { ORPCError } from "@orpc/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

class MemoryRedis implements RedisPort {
	private values = new Map<
		string,
		{ value: string; expiresAt: number | null }
	>();

	async ping(): Promise<boolean> {
		return true;
	}

	async get(key: string): Promise<string | null> {
		const entry = this.values.get(key);
		if (!entry) return null;
		if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
			this.values.delete(key);
			return null;
		}
		return entry.value;
	}

	async set(
		key: string,
		value: string,
		options?: { px?: number },
	): Promise<void> {
		this.values.set(key, {
			value,
			expiresAt: options?.px ? Date.now() + options.px : null,
		});
	}

	async setNx(key: string, value: string, px: number): Promise<boolean> {
		const existing = await this.get(key);
		if (existing !== null) return false;
		await this.set(key, value, { px });
		return true;
	}

	async del(...keys: string[]): Promise<void> {
		for (const key of keys) this.values.delete(key);
	}

	async incr(key: string): Promise<number> {
		const current = Number((await this.get(key)) ?? "0") + 1;
		const entry = this.values.get(key);
		this.values.set(key, {
			value: String(current),
			expiresAt: entry?.expiresAt ?? null,
		});
		return current;
	}

	async pexpire(key: string, milliseconds: number): Promise<void> {
		const entry = this.values.get(key);
		if (!entry) return;
		entry.expiresAt = Date.now() + milliseconds;
	}

	async pttl(key: string): Promise<number> {
		const entry = this.values.get(key);
		if (!entry) return -2;
		if (entry.expiresAt === null) return -1;
		return Math.max(-2, entry.expiresAt - Date.now());
	}
}

const TEST_SECRET = "test-share-access-secret-key-for-hmac-32bytes";
const databaseUrl = process.env.DATABASE_URL ?? "";

async function expectOrpcError(
	promise: Promise<unknown>,
	code: string,
): Promise<ORPCError<string, unknown>> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(ORPCError);
		const orpcError = error as ORPCError<string, unknown>;
		expect(orpcError.code).toBe(code);
		return orpcError;
	}
	throw new Error(`期望抛出 ORPCError(${code})，但操作成功了`);
}

describe.skipIf(!databaseUrl)("分享链接实时授权深模块（ShareAccess）", () => {
	let db: Database;
	const createdShareIds: string[] = [];
	const createdNodeIds: string[] = [];
	const runTag = `${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
	let seq = 0;

	function nextId(prefix: string): string {
		seq += 1;
		return `test_${prefix}_${runTag}_${seq}`;
	}

	async function insertNode(input: {
		name: string;
		type: "file" | "folder";
		parentId?: string | null;
		size?: number;
		mimeType?: string | null;
		deletedAt?: Date | null;
	}) {
		const id = nextId("node");
		const parentId = input.parentId ?? null;
		const parentKey = parentId ?? `test_root_${runTag}`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id,
			parentId,
			parentKey,
			name: input.name,
			nameNormalized: `${input.name.toLowerCase()}_${id}`,
			type: input.type,
			size: input.size ?? 0,
			mimeType: input.mimeType ?? (input.type === "file" ? "text/plain" : null),
			extension: input.type === "file" ? ".txt" : null,
			deletedAt: input.deletedAt ?? null,
			createdAt: now,
			updatedAt: now,
		});
		createdNodeIds.push(id);
		return id;
	}

	async function insertShare(input: {
		nodeId: string;
		password?: string | null;
		expiresAt?: Date | null;
		revokedAt?: Date | null;
		displayName?: string | null;
	}) {
		const id = nextId("share");
		const token = randomToken(32);
		const passwordHash = input.password
			? await hashPassword(input.password)
			: null;
		const now = new Date();
		await db.insert(shareLinks).values({
			id,
			nodeId: input.nodeId,
			tokenHash: sha256Hex(token),
			passwordHash,
			passwordFingerprint: passwordFingerprint(passwordHash),
			displayName: input.displayName ?? null,
			expiresAt: input.expiresAt ?? null,
			revokedAt: input.revokedAt ?? null,
			createdAt: now,
			updatedAt: now,
		});
		createdShareIds.push(id);
		return { id, token };
	}

	async function getShareRow(shareId: string) {
		const rows = await db
			.select()
			.from(shareLinks)
			.where(eq(shareLinks.id, shareId))
			.limit(1);
		const row = rows[0];
		if (!row) {
			throw new Error(`分享记录 ${shareId} 不存在`);
		}
		return row;
	}

	beforeAll(() => {
		db = createDb({ DATABASE_URL: databaseUrl });
	});

	afterEach(async () => {
		if (createdShareIds.length) {
			await db
				.delete(shareLinks)
				.where(inArray(shareLinks.id, [...createdShareIds]));
			createdShareIds.length = 0;
		}
		if (createdNodeIds.length) {
			await db
				.delete(driveNodes)
				.where(inArray(driveNodes.id, [...createdNodeIds]));
			createdNodeIds.length = 0;
		}
	});

	afterAll(async () => {
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	it("有效分享访问与计数递增（含 listSharedFolder 与多层嵌套子树）", async () => {
		const currentTime = new Date("2026-12-04T08:00:00.000Z");
		const redis = new MemoryRedis();
		const shareAccess = createShareAccess({
			db,
			redis,
			secret: TEST_SECRET,
			now: () => currentTime,
		});

		const rootFolderId = await insertNode({ name: "共享目录", type: "folder" });
		const subFolderId = await insertNode({
			name: "子目录",
			type: "folder",
			parentId: rootFolderId,
		});
		const nestedFileId = await insertNode({
			name: "深层文件.txt",
			type: "file",
			parentId: subFolderId,
			size: 128,
		});
		const { id: shareId, token } = await insertShare({ nodeId: rootFolderId });

		// inspectShare 不触发访问计数
		const inspected = await shareAccess.inspectShare({ token });
		expect(inspected.nodeId).toBe(rootFolderId);
		expect(inspected.nodeType).toBe("folder");
		expect(inspected.requiresPassword).toBe(false);
		expect(inspected.unlocked).toBe(true);
		expect(inspected.expired).toBe(false);

		let row = await getShareRow(shareId);
		expect(row.accessCount).toBe(0);
		expect(row.downloadCount).toBe(0);
		expect(row.lastAccessedAt).toBeNull();

		// listSharedFolder 根目录并递增 accessCount
		const rootListing = await shareAccess.listSharedFolder({ token });
		expect(rootListing.items.map((item) => item.id)).toEqual([subFolderId]);
		expect(rootListing.breadcrumb).toEqual([
			{ id: rootFolderId, name: "共享目录" },
		]);

		row = await getShareRow(shareId);
		expect(row.accessCount).toBe(1);
		expect(row.downloadCount).toBe(0);
		expect(row.lastAccessedAt?.toISOString()).toBe(currentTime.toISOString());

		// listSharedFolder 二级子目录并再次递增 accessCount
		const subListing = await shareAccess.listSharedFolder({
			token,
			parentId: subFolderId,
		});
		expect(subListing.items.map((item) => item.id)).toEqual([nestedFileId]);
		expect(subListing.breadcrumb).toEqual([
			{ id: rootFolderId, name: "共享目录" },
			{ id: subFolderId, name: "子目录" },
		]);

		row = await getShareRow(shareId);
		expect(row.accessCount).toBe(2);

		// authorizeNodeAccess 校验深层嵌套文件并返回该目标节点本身
		const authorizedAccess = await shareAccess.authorizeNodeAccess({
			token,
			nodeId: nestedFileId,
			kind: "access",
			expectedType: "file",
		});
		expect(authorizedAccess.node.id).toBe(nestedFileId);
		expect(authorizedAccess.node.name).toBe("深层文件.txt");

		const authorizedDownload = await shareAccess.authorizeNodeAccess({
			token,
			nodeId: nestedFileId,
			kind: "download",
			expectedType: "file",
		});
		expect(authorizedDownload.node.id).toBe(nestedFileId);

		// kind: "none" 不递增计数
		await shareAccess.authorizeNodeAccess({
			token,
			nodeId: nestedFileId,
			kind: "none",
		});

		row = await getShareRow(shareId);
		expect(row.accessCount).toBe(3);
		expect(row.downloadCount).toBe(1);
	});

	it("撤销、过期与目标节点软删入回收站均立即失效", async () => {
		let currentTime = new Date("2026-12-04T08:00:00.000Z");
		const redis = new MemoryRedis();
		const shareAccess = createShareAccess({
			db,
			redis,
			secret: TEST_SECRET,
			now: () => currentTime,
		});

		// 1. 撤销立即失效
		const fileA = await insertNode({ name: "撤销测试.txt", type: "file" });
		const shareA = await insertShare({ nodeId: fileA });
		expect(
			(await shareAccess.inspectShare({ token: shareA.token })).nodeId,
		).toBe(fileA);
		await db
			.update(shareLinks)
			.set({ revokedAt: currentTime })
			.where(eq(shareLinks.id, shareA.id));
		await expectOrpcError(
			shareAccess.inspectShare({ token: shareA.token }),
			"NOT_FOUND",
		);
		await expectOrpcError(
			shareAccess.authorizeNodeAccess({ token: shareA.token, kind: "access" }),
			"NOT_FOUND",
		);
		await expectOrpcError(
			shareAccess.listSharedFolder({ token: shareA.token }),
			"NOT_FOUND",
		);

		// 2. 过期立即失效
		const fileB = await insertNode({ name: "过期测试.txt", type: "file" });
		const shareB = await insertShare({
			nodeId: fileB,
			expiresAt: new Date("2026-12-04T08:30:00.000Z"),
		});
		expect(
			(await shareAccess.inspectShare({ token: shareB.token })).expired,
		).toBe(false);

		currentTime = new Date("2026-12-04T08:30:01.000Z");
		expect(
			(await shareAccess.inspectShare({ token: shareB.token })).expired,
		).toBe(true);
		await expectOrpcError(
			shareAccess.authorizeNodeAccess({ token: shareB.token, kind: "access" }),
			"NOT_FOUND",
		);
		await expectOrpcError(
			shareAccess.listSharedFolder({ token: shareB.token }),
			"NOT_FOUND",
		);
		await expectOrpcError(
			shareAccess.unlockShare({
				token: shareB.token,
				password: "any-password",
				ip: "127.0.0.1",
			}),
			"NOT_FOUND",
		);

		// 3. 目标节点软删入回收站立即失效
		const fileC = await insertNode({ name: "软删测试.txt", type: "file" });
		const shareC = await insertShare({ nodeId: fileC });
		await db
			.update(driveNodes)
			.set({ deletedAt: currentTime })
			.where(eq(driveNodes.id, fileC));
		await expectOrpcError(
			shareAccess.inspectShare({ token: shareC.token }),
			"NOT_FOUND",
		);
		await expectOrpcError(
			shareAccess.authorizeNodeAccess({
				token: shareC.token,
				kind: "download",
			}),
			"NOT_FOUND",
		);
	});

	it("密码解锁、错误密码限流与改密码后旧 Cookie 自动失效", async () => {
		const currentTime = new Date("2026-12-04T09:00:00.000Z");
		const redis = new MemoryRedis();
		const shareAccess = createShareAccess({
			db,
			redis,
			secret: TEST_SECRET,
			now: () => currentTime,
		});

		const folderId = await insertNode({ name: "加密目录", type: "folder" });
		const fileId = await insertNode({
			name: "机密.txt",
			type: "file",
			parentId: folderId,
		});
		const { id: shareId, token } = await insertShare({
			nodeId: folderId,
			password: "OldPassword123",
		});

		// 未解锁状态
		const lockedInfo = await shareAccess.inspectShare({ token });
		expect(lockedInfo.requiresPassword).toBe(true);
		expect(lockedInfo.unlocked).toBe(false);
		await expectOrpcError(
			shareAccess.authorizeNodeAccess({
				token,
				nodeId: fileId,
				kind: "download",
			}),
			"FORBIDDEN",
		);
		await expectOrpcError(shareAccess.listSharedFolder({ token }), "FORBIDDEN");

		// 连续 10 次错误密码触发同 IP 限流
		for (let i = 0; i < 10; i += 1) {
			await expectOrpcError(
				shareAccess.unlockShare({
					token,
					password: `WrongPass_${i}`,
					ip: "10.0.0.1",
				}),
				"FORBIDDEN",
			);
		}
		await expectOrpcError(
			shareAccess.unlockShare({
				token,
				password: "OldPassword123",
				ip: "10.0.0.1",
			}),
			"TOO_MANY_REQUESTS",
		);

		// 不同 IP 可正常解锁并签发 HttpOnly Cookie
		const unlockResult = await shareAccess.unlockShare({
			token,
			password: "OldPassword123",
			ip: "10.0.0.2",
		});
		expect(unlockResult.ok).toBe(true);
		expect(unlockResult.setCookie).toContain("HttpOnly");
		expect(unlockResult.setCookie).toContain("Max-Age=1800");
		const oldCookieHeader = `${unlockResult.cookieName}=${unlockResult.cookieValue}`;

		const unlockedInfo = await shareAccess.inspectShare({
			token,
			cookieHeader: oldCookieHeader,
		});
		expect(unlockedInfo.unlocked).toBe(true);

		const listing = await shareAccess.listSharedFolder({
			token,
			cookieHeader: oldCookieHeader,
		});
		expect(listing.items.map((item) => item.id)).toEqual([fileId]);

		// 修改密码后，旧 Cookie 立即失效（密码指纹不匹配）
		const newPasswordHash = await hashPassword("NewPassword456");
		await db
			.update(shareLinks)
			.set({
				passwordHash: newPasswordHash,
				passwordFingerprint: passwordFingerprint(newPasswordHash),
			})
			.where(eq(shareLinks.id, shareId));

		const invalidatedInfo = await shareAccess.inspectShare({
			token,
			cookieHeader: oldCookieHeader,
		});
		expect(invalidatedInfo.unlocked).toBe(false);
		await expectOrpcError(
			shareAccess.authorizeNodeAccess({
				token,
				cookieHeader: oldCookieHeader,
				nodeId: fileId,
				kind: "download",
			}),
			"FORBIDDEN",
		);

		// 使用新密码重新解锁后恢复访问
		const reUnlocked = await shareAccess.unlockShare({
			token,
			password: "NewPassword456",
			ip: "10.0.0.2",
		});
		const newCookieHeader = `${reUnlocked.cookieName}=${reUnlocked.cookieValue}`;
		const authorized = await shareAccess.authorizeNodeAccess({
			token,
			cookieHeader: newCookieHeader,
			nodeId: fileId,
			kind: "download",
		});
		expect(authorized.node.id).toBe(fileId);
	});

	it("越权访问分享子树之外的节点或已删除子节点被拒", async () => {
		const redis = new MemoryRedis();
		const shareAccess = createShareAccess({
			db,
			redis,
			secret: TEST_SECRET,
		});

		const sharedFolderId = await insertNode({ name: "公开夹", type: "folder" });
		const deletedSubFolderId = await insertNode({
			name: "已删子夹",
			type: "folder",
			parentId: sharedFolderId,
			deletedAt: new Date(),
		});
		const childUnderDeletedId = await insertNode({
			name: "孤立文件.txt",
			type: "file",
			parentId: deletedSubFolderId,
		});

		const outsideFolderId = await insertNode({
			name: "私密夹",
			type: "folder",
		});
		const outsideFileId = await insertNode({
			name: "私密文件.txt",
			type: "file",
			parentId: outsideFolderId,
		});

		const { id: shareId, token } = await insertShare({
			nodeId: sharedFolderId,
		});

		// 越权访问外部文件夹与外部文件
		await expectOrpcError(
			shareAccess.listSharedFolder({ token, parentId: outsideFolderId }),
			"NOT_FOUND",
		);
		await expectOrpcError(
			shareAccess.authorizeNodeAccess({
				token,
				nodeId: outsideFileId,
				kind: "download",
			}),
			"NOT_FOUND",
		);

		// 访问已软删祖先下的节点
		await expectOrpcError(
			shareAccess.authorizeNodeAccess({
				token,
				nodeId: childUnderDeletedId,
				kind: "access",
			}),
			"NOT_FOUND",
		);

		// 被拒请求不应递增任何统计计数
		const row = await getShareRow(shareId);
		expect(row.accessCount).toBe(0);
		expect(row.downloadCount).toBe(0);
	});
});
