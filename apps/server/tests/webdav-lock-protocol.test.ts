import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import {
	createWebdavProtocolHandler,
	type LockStore,
	type WebdavRequestContext,
} from "@cloudstorage/api/webdav";
import {
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
	user,
	webdavCredentials,
} from "@cloudstorage/db";
import { hashPassword } from "@cloudstorage/storage";
import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import type { Services } from "../src/services";
import { registerWebdav } from "../src/webdav";
import { createMemoryLockStore } from "./helpers/memory-lock-store";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";
import {
	createMemoryRedisPort,
	type MemoryRedisPort,
} from "./helpers/memory-redis";

const XML_DECL = '<?xml version="1.0" encoding="utf-8"?>';
const LOCK_TOKEN_PATTERN = /^<opaquelocktoken:[0-9a-f-]{36}>$/;

// LOCK/UNLOCK 协议路径只依赖锁端口与请求头，不读取 DB、存储或队列；
// 这里用最小已认证上下文直调处理器，证明锁语义可以脱离服务与数据库验证。
const testUser = {
	id: "user-lock-protocol",
	name: "锁协议测试用户",
	email: "lock-protocol@example.local",
	emailVerified: true,
	username: "lock-protocol",
	displayUsername: "lock-protocol",
	role: "admin" as const,
	mustChangePassword: false,
	disabled: false,
	createdAt: "2026-12-01T00:00:00.000Z",
	updatedAt: "2026-12-01T00:00:00.000Z",
};

// 写方法端口：LOCK/UNLOCK 路径不应触碰，注入抛错桩以证明不依赖文件空间与审计。
const unusedWritePorts = {
	createFileSpace: () => {
		throw new Error("LOCK/UNLOCK 协议不应创建文件空间");
	},
	audit: async () => {
		throw new Error("LOCK/UNLOCK 协议不应写审计");
	},
};

const testContext = {
	db: undefined,
	auth: undefined,
	session: null,
	user: testUser,
	requestHeaders: new Headers(),
	setCookie: () => undefined,
	ip: "127.0.0.1",
	requestId: "lock-protocol-test",
	env: {
		BETTER_AUTH_SECRET: "test-secret",
		STORAGE_ENCRYPTION_KEY: "test-key",
		NODE_ENV: "test",
	},
	storage: undefined,
	queue: undefined,
	mailer: undefined,
	redis: null,
	now: () => new Date(),
} as unknown as WebdavRequestContext;

function lockResponseXml(input: {
	timeout: number;
	token: string;
	lockroot: string;
}): string {
	return (
		XML_DECL +
		'<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock>' +
		"<D:locktype><D:write/></D:locktype>" +
		"<D:lockscope><D:exclusive/></D:lockscope>" +
		"<D:depth>infinity</D:depth>" +
		`<D:timeout>Second-${input.timeout}</D:timeout>` +
		`<D:locktoken><D:href>${input.token}</D:href></D:locktoken>` +
		`<D:lockroot><D:href>${input.lockroot}</D:href></D:lockroot>` +
		"</D:activelock></D:lockdiscovery></D:prop>"
	);
}

function invokeHandler(
	target: ReturnType<typeof createWebdavProtocolHandler>,
	path: string,
	init: RequestInit & { method: string },
): Promise<Response> {
	return target(new Request(`http://localhost${path}`, init), testContext);
}

describe("WebDAV LOCK/UNLOCK 协议（直调处理器 + 内存 LockStore）", () => {
	let now: number;
	let lockStore: ReturnType<typeof createMemoryLockStore>;
	let handler: ReturnType<typeof createWebdavProtocolHandler>;

	beforeEach(() => {
		now = 1_000_000;
		lockStore = createMemoryLockStore({ now: () => now });
		handler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});
	});

	function request(
		path: string,
		init: RequestInit & { method: string },
	): Promise<Response> {
		return handler(new Request(`http://localhost${path}`, init), testContext);
	}

	function lock(
		path: string,
		headers: Record<string, string> = {},
		body?: string,
	): Promise<Response> {
		return request(path, {
			method: "LOCK",
			headers,
			...(body === undefined ? {} : { body }),
		});
	}

	it("取得 WebDAV 锁：200、Lock-Token、完整锁 XML、锁键与 TTL", async () => {
		const res = await lock("/webdav/ProtoRoot/Docs/report.txt");
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe(
			"application/xml; charset=utf-8",
		);
		const lockTokenHeader = res.headers.get("lock-token");
		expect(lockTokenHeader).toMatch(LOCK_TOKEN_PATTERN);
		const token = lockTokenHeader?.slice(1, -1) ?? "";
		expect(await res.text()).toBe(
			lockResponseXml({
				timeout: 1800,
				token,
				lockroot: "/webdav/ProtoRoot/Docs/report.txt",
			}),
		);

		const key = "webdav:lock:protoroot/docs/report.txt";
		expect(lockStore.keys()).toEqual([key]);
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(1_800_000);
	});

	it("根路径 LOCK：lockroot 为 /webdav/，锁键为 webdav:lock:，尊重 X-Forwarded-Prefix", async () => {
		const res = await lock("/webdav/", {
			Timeout: "Second-600",
			"X-Forwarded-Prefix": "/api",
		});
		expect(res.status).toBe(200);
		const token = (res.headers.get("lock-token") ?? "").slice(1, -1);
		expect(await res.text()).toBe(
			lockResponseXml({
				timeout: 600,
				token,
				lockroot: "/api/webdav/",
			}),
		);
		expect(lockStore.keys()).toEqual(["webdav:lock:"]);
		expect(lockStore.remainingTtl("webdav:lock:")).toBe(600_000);
	});

	it("目录路径 LOCK：lockroot 不补尾斜杠，锁键按目录段规范化", async () => {
		const res = await lock("/webdav/ProtoRoot/Docs/", {
			Timeout: "Second-120",
		});
		expect(res.status).toBe(200);
		const token = (res.headers.get("lock-token") ?? "").slice(1, -1);
		expect(await res.text()).toBe(
			lockResponseXml({
				timeout: 120,
				token,
				lockroot: "/webdav/ProtoRoot/Docs",
			}),
		);
		expect(lockStore.keys()).toEqual(["webdav:lock:protoroot/docs"]);
		expect(lockStore.remainingTtl("webdav:lock:protoroot/docs")).toBe(120_000);
	});

	it("Timeout 只认大小写敏感的 Second-<整数> 并取第一个，夹在 60–3600 秒，缺省 1800", async () => {
		const cases: { timeout?: string; seconds: number }[] = [
			{ seconds: 1800 },
			{ timeout: "Second-60", seconds: 60 },
			{ timeout: "Second-30", seconds: 60 },
			{ timeout: "Second-0", seconds: 60 },
			{ timeout: "Second-3600", seconds: 3600 },
			{ timeout: "Second-9999", seconds: 3600 },
			{ timeout: "Second-600", seconds: 600 },
			{ timeout: "second-600", seconds: 1800 },
			{ timeout: "Second-abc", seconds: 1800 },
			{ timeout: "Infinite", seconds: 1800 },
			{ timeout: "Second-12.5", seconds: 60 },
			{ timeout: "Second-120, Second-900", seconds: 120 },
			{ timeout: "Infinite, Second-600", seconds: 600 },
		];
		for (const [index, item] of cases.entries()) {
			const path = `/webdav/ProtoRoot/timeout-${index}.txt`;
			const headers: Record<string, string> = {};
			if (item.timeout !== undefined) headers.Timeout = item.timeout;
			const res = await lock(path, headers);
			expect(res.status, String(item.timeout)).toBe(200);
			const xml = await res.text();
			expect(xml, String(item.timeout)).toContain(
				`<D:timeout>Second-${item.seconds}</D:timeout>`,
			);
			const key = `webdav:lock:protoroot/timeout-${index}.txt`;
			expect(lockStore.remainingTtl(key), String(item.timeout)).toBe(
				item.seconds * 1000,
			);
		}
	});

	it("同一路径已有锁时：无令牌或错误令牌 → 423，原锁令牌与 TTL 不变", async () => {
		const path = "/webdav/ProtoRoot/conflict.txt";
		const key = "webdav:lock:protoroot/conflict.txt";
		const first = await lock(path, { Timeout: "Second-120" });
		expect(first.status).toBe(200);
		const token = (first.headers.get("lock-token") ?? "").slice(1, -1);

		const noToken = await lock(path, { Timeout: "Second-3600" });
		expect(noToken.status).toBe(423);
		expect(await noToken.text()).toBe("资源已被锁定");
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(120_000);

		const wrongToken = await lock(path, {
			If: "(<opaquelocktoken:00000000-0000-4000-8000-000000000000>)",
			Timeout: "Second-3600",
		});
		expect(wrongToken.status).toBe(423);
		expect(await wrongToken.text()).toBe("资源已被锁定");
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(120_000);
	});

	it("目录锁阻止子路径 LOCK；带祖先完整 token 或裸 UUID 可放行", async () => {
		const dirRes = await lock("/webdav/ProtoRoot/Docs", {
			Timeout: "Second-300",
		});
		expect(dirRes.status).toBe(200);
		const dirToken = (dirRes.headers.get("lock-token") ?? "").slice(1, -1);

		const childPath = "/webdav/ProtoRoot/Docs/child.txt";
		const blocked = await lock(childPath);
		expect(blocked.status).toBe(423);
		expect(await blocked.text()).toBe("资源已被锁定");
		expect(
			await lockStore.get("webdav:lock:protoroot/docs/child.txt"),
		).toBeNull();

		const withToken = await lock(childPath, { If: `(<${dirToken}>)` });
		expect(withToken.status).toBe(200);
		const childToken = (withToken.headers.get("lock-token") ?? "").slice(1, -1);
		expect(childToken).not.toBe(dirToken);
		expect(await lockStore.get("webdav:lock:protoroot/docs/child.txt")).toBe(
			childToken,
		);
		expect(await lockStore.get("webdav:lock:protoroot/docs")).toBe(dirToken);

		const bareUuid = dirToken.replace("opaquelocktoken:", "");
		const sibling = await lock("/webdav/ProtoRoot/Docs/sibling.txt", {
			If: `(<${bareUuid}>)`,
		});
		expect(sibling.status).toBe(200);
	});

	it("根锁阻止任意子路径 LOCK，带根令牌可放行", async () => {
		const rootRes = await lock("/webdav/", { Timeout: "Second-300" });
		expect(rootRes.status).toBe(200);
		const rootToken = (rootRes.headers.get("lock-token") ?? "").slice(1, -1);

		const blocked = await lock("/webdav/AnyRoot/AnyFile.txt");
		expect(blocked.status).toBe(423);
		expect(await lockStore.get("webdav:lock:anyroot/anyfile.txt")).toBeNull();

		const allowed = await lock("/webdav/AnyRoot/AnyFile.txt", {
			If: `(<${rootToken}>)`,
		});
		expect(allowed.status).toBe(200);
		expect(await lockStore.get("webdav:lock:")).toBe(rootToken);
	});

	it("忽略 Depth 与请求体：恒为独占写锁、depth infinity，不解析 lockinfo", async () => {
		const path = "/webdav/ProtoRoot/lockinfo-body.txt";
		const res = await lock(
			path,
			{ Depth: "0", "Content-Type": "application/xml" },
			'<D:lockinfo xmlns:D="DAV:"><D:lockscope><D:shared/></D:lockscope><D:locktype><D:write/></D:locktype><D:owner><D:href>mailto:other@example.com</D:href></D:owner></D:lockinfo>',
		);
		expect(res.status).toBe(200);
		const token = (res.headers.get("lock-token") ?? "").slice(1, -1);
		const xml = await res.text();
		expect(xml).toBe(lockResponseXml({ timeout: 1800, token, lockroot: path }));
		expect(xml).not.toContain("<D:shared/>");
		expect(xml).not.toContain("owner");
		expect(xml).toContain("<D:depth>infinity</D:depth>");

		// 坏 XML 请求体同样被忽略
		const malformed = await lock(
			"/webdav/ProtoRoot/bad-body.txt",
			{},
			"<D:lockinfo",
		);
		expect(malformed.status).toBe(200);
	});

	it("If 带完整 token 续期：200、令牌不变、TTL 重置；裸 UUID 不算续期", async () => {
		const path = "/webdav/ProtoRoot/renew.txt";
		const key = "webdav:lock:protoroot/renew.txt";
		const first = await lock(path, { Timeout: "Second-120" });
		expect(first.status).toBe(200);
		const token = (first.headers.get("lock-token") ?? "").slice(1, -1);
		expect(lockStore.remainingTtl(key)).toBe(120_000);

		now += 40_000;
		expect(lockStore.remainingTtl(key)).toBe(80_000);

		// 裸 UUID 能通过祖先/自身检查，但续期分支只认完整 token（既有边界）
		const bareUuid = token.replace("opaquelocktoken:", "");
		const bareRenew = await lock(path, {
			If: `(<${bareUuid}>)`,
			Timeout: "Second-3600",
		});
		expect(bareRenew.status).toBe(423);
		expect(await bareRenew.text()).toBe("资源已被锁定");
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(80_000);

		// 完整 token 续期：令牌不变、TTL 重置为 300 秒
		const renewed = await lock(path, {
			If: `(<${token}>)`,
			Timeout: "Second-300",
		});
		expect(renewed.status).toBe(200);
		expect(renewed.headers.get("lock-token")).toBe(`<${token}>`);
		expect(await renewed.text()).toBe(
			lockResponseXml({ timeout: 300, token, lockroot: path }),
		);
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(300_000);
	});

	it("续期比较失败（已被释放或替换）→ 423，不复活旧令牌也不覆盖他人锁", async () => {
		const key = "webdav:lock:protoroot/raced.txt";
		const token = "opaquelocktoken:11111111-1111-4111-8111-111111111111";
		const racedStore: LockStore = {
			get: (lockKeyValue) => lockStore.get(lockKeyValue),
			setIfAbsent: (lockKeyValue, value, ttlMs) =>
				lockStore.setIfAbsent(lockKeyValue, value, ttlMs),
			compareAndRenew: async () => false,
			compareAndDelete: (lockKeyValue, expectedToken) =>
				lockStore.compareAndDelete(lockKeyValue, expectedToken),
		};
		const racedHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore: racedStore,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});
		await lockStore.setIfAbsent(key, token, 60_000);

		const res = await racedHandler(
			new Request("http://localhost/webdav/ProtoRoot/raced.txt", {
				method: "LOCK",
				headers: { If: `(<${token}>)`, Timeout: "Second-300" },
			}),
			testContext,
		);
		expect(res.status).toBe(423);
		expect(await res.text()).toBe("资源已被锁定");
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(60_000);
	});

	it("大小写与 NFC/NFD 等价路径命中同一锁：冲突与续期", async () => {
		const nfdName = "Cafe\u0301.txt";
		const nfcName = "Caf\u00e9.txt";
		const upperNfc = nfcName.toUpperCase();
		const canonicalKey = "webdav:lock:protoroot/caf\u00e9.txt";

		const first = await lock(
			`/webdav/ProtoRoot/${encodeURIComponent(nfdName)}`,
			{ Timeout: "Second-120" },
		);
		expect(first.status).toBe(200);
		const token = (first.headers.get("lock-token") ?? "").slice(1, -1);
		expect(lockStore.keys()).toEqual([canonicalKey]);

		// 等价大写 NFC 写法：无令牌冲突
		const conflict = await lock(
			`/webdav/ProtoRoot/${encodeURIComponent(upperNfc)}`,
		);
		expect(conflict.status).toBe(423);
		expect(await conflict.text()).toBe("资源已被锁定");
		expect(await lockStore.get(canonicalKey)).toBe(token);

		// 换一种等价写法续期：命中同一把锁，令牌不变、TTL 更新
		now += 20_000;
		const renewed = await lock(
			`/webdav/ProtoRoot/${encodeURIComponent(upperNfc)}`,
			{ If: `(<${token}>)`, Timeout: "Second-300" },
		);
		expect(renewed.status).toBe(200);
		expect(renewed.headers.get("lock-token")).toBe(`<${token}>`);
		const xml = await renewed.text();
		expect(xml).toContain(
			`<D:locktoken><D:href>${token}</D:href></D:locktoken>`,
		);
		expect(xml).toContain("<D:timeout>Second-300</D:timeout>");
		expect(xml).toContain(
			`<D:lockroot><D:href>/webdav/ProtoRoot/${encodeURIComponent(upperNfc)}</D:href></D:lockroot>`,
		);
		expect(await lockStore.get(canonicalKey)).toBe(token);
		expect(lockStore.remainingTtl(canonicalKey)).toBe(300_000);

		// 另一种 NFD 小写写法：无令牌仍冲突
		const lowerNfd = nfdName.toLowerCase();
		const conflictAgain = await lock(
			`/webdav/ProtoRoot/${encodeURIComponent(lowerNfd)}`,
		);
		expect(conflictAgain.status).toBe(423);
		expect(await lockStore.get(canonicalKey)).toBe(token);
	});

	function unlock(
		path: string,
		headers: Record<string, string> = {},
	): Promise<Response> {
		return request(path, { method: "UNLOCK", headers });
	}

	it("UNLOCK 缺令牌 400；无锁/错令牌/已过期 409 且不释放原锁；正确令牌 204", async () => {
		const path = "/webdav/ProtoRoot/unlock.txt";
		const key = "webdav:lock:protoroot/unlock.txt";

		// 无锁：带任意令牌 → 409
		const noLock = await unlock(path, {
			"Lock-Token": "<opaquelocktoken:00000000-0000-4000-8000-000000000000>",
		});
		expect(noLock.status).toBe(409);
		expect(await noLock.text()).toBe("锁令牌不匹配");
		expect(lockStore.keys()).toEqual([]);

		const first = await lock(path, { Timeout: "Second-120" });
		expect(first.status).toBe(200);
		const token = (first.headers.get("lock-token") ?? "").slice(1, -1);

		// 缺头与去尖括号后为空都 → 400，不触及锁
		const missing = await unlock(path);
		expect(missing.status).toBe(400);
		expect(await missing.text()).toBe("缺少 Lock-Token");
		expect(missing.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		const emptyBrackets = await unlock(path, { "Lock-Token": "<>" });
		expect(emptyBrackets.status).toBe(400);
		expect(await emptyBrackets.text()).toBe("缺少 Lock-Token");
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(120_000);

		// 错误令牌 → 409，原锁仍在
		const wrong = await unlock(path, {
			"Lock-Token": "<opaquelocktoken:00000000-0000-4000-8000-000000000000>",
		});
		expect(wrong.status).toBe(409);
		expect(await wrong.text()).toBe("锁令牌不匹配");
		expect(await lockStore.get(key)).toBe(token);
		expect(lockStore.remainingTtl(key)).toBe(120_000);

		// 正确令牌 → 204 空体，锁被删除；再次解锁（已无锁）→ 409
		const ok = await unlock(path, { "Lock-Token": `<${token}>` });
		expect(ok.status).toBe(204);
		expect(await ok.text()).toBe("");
		expect(await lockStore.get(key)).toBeNull();
		expect(lockStore.keys()).toEqual([]);
		const again = await unlock(path, { "Lock-Token": `<${token}>` });
		expect(again.status).toBe(409);
		expect(await again.text()).toBe("锁令牌不匹配");
	});

	it("UNLOCK 已过期锁 → 409；过期后可重新取得新令牌", async () => {
		const path = "/webdav/ProtoRoot/expired.txt";
		const key = "webdav:lock:protoroot/expired.txt";
		const first = await lock(path, { Timeout: "Second-60" });
		expect(first.status).toBe(200);
		const oldToken = (first.headers.get("lock-token") ?? "").slice(1, -1);

		now += 60_000;
		const expiredUnlock = await unlock(path, {
			"Lock-Token": `<${oldToken}>`,
		});
		expect(expiredUnlock.status).toBe(409);
		expect(await expiredUnlock.text()).toBe("锁令牌不匹配");
		expect(await lockStore.get(key)).toBeNull();

		const reacquired = await lock(path, { Timeout: "Second-60" });
		expect(reacquired.status).toBe(200);
		const newToken = (reacquired.headers.get("lock-token") ?? "").slice(1, -1);
		expect(newToken).not.toBe(oldToken);
		expect(await lockStore.get(key)).toBe(newToken);
	});

	it("UNLOCK 接受不带尖括号的令牌，等价 NFC/NFD 写法命中同一把锁", async () => {
		const nfdName = "Cafe\u0301.txt";
		const nfcName = "Caf\u00e9.txt";
		const lowerNfc = nfcName.toLowerCase();
		const upperNfd = nfdName.toUpperCase();
		const canonicalKey = "webdav:lock:protoroot/caf\u00e9.txt";

		const first = await lock(
			`/webdav/ProtoRoot/${encodeURIComponent(nfdName)}`,
			{ Timeout: "Second-300" },
		);
		expect(first.status).toBe(200);
		const token = (first.headers.get("lock-token") ?? "").slice(1, -1);
		expect(lockStore.keys()).toEqual([canonicalKey]);

		// 换取 NFD 大写写法解锁，且令牌不带尖括号也可识别
		const unlocked = await unlock(
			`/webdav/ProtoRoot/${encodeURIComponent(upperNfd)}`,
			{ "Lock-Token": token },
		);
		expect(unlocked.status).toBe(204);
		expect(await unlocked.text()).toBe("");
		expect(await lockStore.get(canonicalKey)).toBeNull();

		// 解锁后可用等价 NFC 小写写法重新上锁
		const relocked = await lock(
			`/webdav/ProtoRoot/${encodeURIComponent(lowerNfc)}`,
		);
		expect(relocked.status).toBe(200);
		const newToken = (relocked.headers.get("lock-token") ?? "").slice(1, -1);
		expect(newToken).not.toBe(token);
		expect(lockStore.keys()).toEqual([canonicalKey]);
	});

	it("锁存储缺失（null 或未注入）：LOCK/UNLOCK 返回纯文本 500，不静默放行", async () => {
		const nullStoreHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore: null,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});
		const omittedStoreHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});

		const lockRes = await invokeHandler(
			nullStoreHandler,
			"/webdav/ProtoRoot/nostore.txt",
			{ method: "LOCK" },
		);
		expect(lockRes.status).toBe(500);
		expect(lockRes.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await lockRes.text()).toBe("Redis 不可用，无法提供 WebDAV 锁");

		// 缺 Lock-Token 时仍先报锁存储不可用（与迁移前顺序一致）
		const unlockMissingToken = await invokeHandler(
			nullStoreHandler,
			"/webdav/ProtoRoot/nostore.txt",
			{ method: "UNLOCK" },
		);
		expect(unlockMissingToken.status).toBe(500);
		expect(unlockMissingToken.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await unlockMissingToken.text()).toBe(
			"Redis 不可用，无法释放 WebDAV 锁",
		);

		const unlockWithToken = await invokeHandler(
			nullStoreHandler,
			"/webdav/ProtoRoot/nostore.txt",
			{
				method: "UNLOCK",
				headers: { "Lock-Token": "<opaquelocktoken:any>" },
			},
		);
		expect(unlockWithToken.status).toBe(500);
		expect(await unlockWithToken.text()).toBe(
			"Redis 不可用，无法释放 WebDAV 锁",
		);

		const omitted = await invokeHandler(
			omittedStoreHandler,
			"/webdav/ProtoRoot/nostore.txt",
			{ method: "LOCK" },
		);
		expect(omitted.status).toBe(500);
		expect(await omitted.text()).toBe("Redis 不可用，无法提供 WebDAV 锁");
	});

	it("锁存储操作抛错：LOCK/UNLOCK 返回 500 既有文案，不覆盖/不释放原锁", async () => {
		const down = async (): Promise<never> => {
			throw new Error("redis down");
		};
		const allThrowingStore: LockStore = {
			get: down,
			setIfAbsent: down,
			compareAndRenew: down,
			compareAndDelete: down,
		};
		const allThrowingHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore: allThrowingStore,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});

		const lockDown = await invokeHandler(
			allThrowingHandler,
			"/webdav/ProtoRoot/down.txt",
			{ method: "LOCK" },
		);
		expect(lockDown.status).toBe(500);
		expect(lockDown.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await lockDown.text()).toBe("Redis 不可用，无法提供 WebDAV 锁");

		const unlockDown = await invokeHandler(
			allThrowingHandler,
			"/webdav/ProtoRoot/down.txt",
			{ method: "UNLOCK", headers: { "Lock-Token": "<opaquelocktoken:any>" } },
		);
		expect(unlockDown.status).toBe(500);
		expect(await unlockDown.text()).toBe("Redis 不可用，无法释放 WebDAV 锁");

		// setIfAbsent 抛错：不得静默放行
		const base = createMemoryLockStore({ now: () => now });
		const setFailingStore: LockStore = {
			get: (key) => base.get(key),
			setIfAbsent: down,
			compareAndRenew: (key, expectedToken, ttlMs) =>
				base.compareAndRenew(key, expectedToken, ttlMs),
			compareAndDelete: (key, expectedToken) =>
				base.compareAndDelete(key, expectedToken),
		};
		const setFailingHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore: setFailingStore,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});
		const setFailingLock = await invokeHandler(
			setFailingHandler,
			"/webdav/ProtoRoot/set-fail.txt",
			{ method: "LOCK" },
		);
		expect(setFailingLock.status).toBe(500);
		expect(await setFailingLock.text()).toBe(
			"Redis 不可用，无法提供 WebDAV 锁",
		);
		expect(base.keys()).toEqual([]);

		// 读取同路径现有锁时抛错：外层同样兜成 500
		let selfGetCount = 0;
		const getFailingStore: LockStore = {
			async get(key) {
				if (key === "webdav:lock:protoroot/get-fail.txt") {
					selfGetCount += 1;
					if (selfGetCount >= 2) throw new Error("redis down");
				}
				return base.get(key);
			},
			setIfAbsent: (key, token, ttlMs) => base.setIfAbsent(key, token, ttlMs),
			compareAndRenew: (key, expectedToken, ttlMs) =>
				base.compareAndRenew(key, expectedToken, ttlMs),
			compareAndDelete: (key, expectedToken) =>
				base.compareAndDelete(key, expectedToken),
		};
		const getFailingHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore: getFailingStore,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});
		const getFailing = await invokeHandler(
			getFailingHandler,
			"/webdav/ProtoRoot/get-fail.txt",
			{ method: "LOCK" },
		);
		expect(getFailing.status).toBe(500);
		expect(await getFailing.text()).toBe("Redis 不可用，无法提供 WebDAV 锁");
		expect(base.keys()).toEqual([]);

		// compareAndRenew 抛错：续期失败不得覆盖原锁
		const renewKey = "webdav:lock:protoroot/renew-fail.txt";
		const renewToken = "opaquelocktoken:22222222-2222-4222-8222-222222222222";
		await base.setIfAbsent(renewKey, renewToken, 120_000);
		const renewFailingStore: LockStore = {
			get: (key) => base.get(key),
			setIfAbsent: (key, token, ttlMs) => base.setIfAbsent(key, token, ttlMs),
			compareAndRenew: down,
			compareAndDelete: (key, expectedToken) =>
				base.compareAndDelete(key, expectedToken),
		};
		const renewFailingHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore: renewFailingStore,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});
		const renewFailing = await invokeHandler(
			renewFailingHandler,
			"/webdav/ProtoRoot/renew-fail.txt",
			{
				method: "LOCK",
				headers: { If: `(<${renewToken}>)`, Timeout: "Second-300" },
			},
		);
		expect(renewFailing.status).toBe(500);
		expect(await renewFailing.text()).toBe("Redis 不可用，无法提供 WebDAV 锁");
		expect(await base.get(renewKey)).toBe(renewToken);
		expect(base.remainingTtl(renewKey)).toBe(120_000);

		// compareAndDelete 抛错：解锁失败不得释放原锁
		const deleteKey = "webdav:lock:protoroot/delete-fail.txt";
		const deleteToken = "opaquelocktoken:33333333-3333-4333-8333-333333333333";
		await base.setIfAbsent(deleteKey, deleteToken, 120_000);
		const deleteFailingStore: LockStore = {
			get: (key) => base.get(key),
			setIfAbsent: (key, token, ttlMs) => base.setIfAbsent(key, token, ttlMs),
			compareAndRenew: (key, expectedToken, ttlMs) =>
				base.compareAndRenew(key, expectedToken, ttlMs),
			compareAndDelete: down,
		};
		const deleteFailingHandler = createWebdavProtocolHandler({
			...unusedWritePorts,
			lockStore: deleteFailingStore,
			streamFile: async () => {
				throw new Error("LOCK/UNLOCK 协议不应调用流式读取端口");
			},
		});
		const deleteFailing = await invokeHandler(
			deleteFailingHandler,
			"/webdav/ProtoRoot/delete-fail.txt",
			{
				method: "UNLOCK",
				headers: { "Lock-Token": `<${deleteToken}>` },
			},
		);
		expect(deleteFailing.status).toBe(500);
		expect(await deleteFailing.text()).toBe("Redis 不可用，无法释放 WebDAV 锁");
		expect(await base.get(deleteKey)).toBe(deleteToken);
		expect(base.remainingTtl(deleteKey)).toBe(120_000);
	});

	it("非法路径在锁逻辑之前返回 400 路径不合法，不触碰锁存储", async () => {
		const badEncoded = await lock("/webdav/%E0%A4%A");
		expect(badEncoded.status).toBe(400);
		expect(await badEncoded.text()).toBe("路径不合法");

		const nul = await lock("/webdav/ProtoRoot/%00evil");
		expect(nul.status).toBe(400);
		expect(await nul.text()).toBe("路径不合法");

		const unlockNul = await unlock("/webdav/ProtoRoot/%00evil", {
			"Lock-Token": "<opaquelocktoken:any>",
		});
		expect(unlockNul.status).toBe(400);
		expect(await unlockNul.text()).toBe("路径不合法");
		expect(lockStore.keys()).toEqual([]);
	});
});

function resolveDatabaseUrl(): string {
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	const envPath = resolve(import.meta.dirname, "../../../.env");
	if (existsSync(envPath)) {
		const text = readFileSync(envPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^DATABASE_URL=(.*)$/);
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行 WebDAV 写锁门集成用例");
}

async function collectSubtreeIds(
	db: Database,
	rootIds: string[],
): Promise<string[]> {
	const result = new Set<string>(rootIds);
	let frontier = [...rootIds];
	while (frontier.length) {
		const rows = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(inArray(driveNodes.parentId, frontier));
		const next: string[] = [];
		for (const row of rows) {
			if (result.has(row.id)) continue;
			result.add(row.id);
			next.push(row.id);
		}
		frontier = next;
	}
	return [...result];
}

// 次接缝：沿用既有 Hono + registerWebdav 集成范式，验证写方法公共锁门仍由
// 协议模块的 checkLock/checkWriteLock 与接入层注入的锁端口完成（不依赖真实 Redis）。
describe("WebDAV 写方法锁门（Hono + registerWebdav + 内存 RedisPort + 真实 PostgreSQL）", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let redis: MemoryRedisPort;
	let deps: Services;
	let app: Hono;
	let testUserId: string;
	let davUsername: string;
	let davPassword: string;
	let davCredentialId: string;
	let authHeader: string;
	let testRootName: string;

	const trackedNodeIds = new Set<string>();

	function buildServices(): Services {
		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-webdav-lock-gate",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-webdav-lock-gate",
				STORAGE_ROOT: storage.rootDir,
				NODE_ENV: "test",
				PORT: "3000",
				WEB_PORT: "3001",
				API_URL: "",
				API_INTERNAL_URL: "http://127.0.0.1:3000",
			},
			db,
			auth: {} as Services["auth"],
			storage,
			queue,
			mailer: {
				async send() {},
				async verify() {
					return { ok: true, message: "ok" };
				},
			} as unknown as Services["mailer"],
			redis,
			redisClient: null,
			queueConnection: null as unknown as Services["queueConnection"],
			async close() {},
		};
	}

	function lockHeaders(
		extra: Record<string, string> = {},
	): Record<string, string> {
		return { Authorization: authHeader, ...extra };
	}

	async function putRequest(
		path: string,
		content: string,
		extraHeaders: Record<string, string> = {},
	): Promise<Response> {
		return app.request(path, {
			method: "PUT",
			headers: {
				Authorization: authHeader,
				"Content-Type": "text/plain",
				"Content-Length": String(Buffer.byteLength(content)),
				...extraHeaders,
			},
			body: content,
		});
	}

	async function insertFolder(
		parentId: string | null,
		name: string,
	): Promise<string> {
		const id = `node_gate_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(driveNodes).values({
			id,
			parentId,
			parentKey: parentId ?? "root",
			name,
			nameNormalized: normalizeNameKey(name),
			type: "folder",
			size: 0,
			mimeType: null,
			checksum: null,
			createdAt: now,
			updatedAt: now,
		});
		trackedNodeIds.add(id);
		return id;
	}

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const existing = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existing[0]) {
			defaultConnection = existing[0];
		} else {
			const id = `conn_gate_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "写锁门测试默认连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!inserted[0]) throw new Error("无法创建默认存储连接");
			defaultConnection = inserted[0];
			createdDefaultConnection = true;
		}

		const suffix = randomUUID().slice(0, 8);
		testUserId = `user_gate_${suffix}`;
		davUsername = `dav_gate_${suffix}`;
		davPassword = `pass_${randomUUID().replace(/-/g, "")}`;
		davCredentialId = `davcred_gate_${suffix}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "WebDAV 写锁门测试用户",
			email: `gate-test-${suffix}@example.local`,
			emailVerified: true,
			username: davUsername,
			displayUsername: davUsername,
			role: "admin",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(webdavCredentials).values({
			id: davCredentialId,
			userId: testUserId,
			name: "Lock Gate Test",
			username: davUsername,
			passwordHash: await hashPassword(davPassword),
			createdAt: now,
		});
		authHeader = `Basic ${Buffer.from(`${davUsername}:${davPassword}`, "utf8").toString("base64")}`;
	});

	beforeEach(async () => {
		trackedNodeIds.clear();
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		redis = createMemoryRedisPort();
		deps = buildServices();
		app = new Hono();
		registerWebdav(app, deps);
		testRootName = `dav-gate-${randomUUID().slice(0, 8)}`;
		await insertFolder(null, testRootName);
	});

	afterEach(async () => {
		if (trackedNodeIds.size > 0) {
			const allIds = await collectSubtreeIds(db, [...trackedNodeIds]);
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, allIds));
			await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
			trackedNodeIds.clear();
		}
		await db.delete(auditLogs).where(eq(auditLogs.actorId, testUserId));
		storage.clear();
		queue.clear();
		redis.clear();
	});

	afterAll(async () => {
		await db
			.delete(webdavCredentials)
			.where(eq(webdavCredentials.id, davCredentialId));
		await db.delete(user).where(eq(user.id, testUserId));
		if (createdDefaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	it("LOCK 后无令牌 PUT 423、带 If 令牌 PUT 201、UNLOCK 后 PUT 204", async () => {
		const path = `/webdav/${testRootName}/gate.txt`;
		const lockRes = await app.request(path, {
			method: "LOCK",
			headers: lockHeaders({ Timeout: "Second-300" }),
		});
		expect(lockRes.status).toBe(200);
		const lockTokenHeader = lockRes.headers.get("lock-token");
		expect(lockTokenHeader).toMatch(LOCK_TOKEN_PATTERN);
		const token = (lockTokenHeader ?? "").slice(1, -1);

		const blocked = await putRequest(path, "blocked");
		expect(blocked.status).toBe(423);
		expect(await blocked.text()).toBe("资源已被锁定");
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);

		const allowed = await putRequest(path, "allowed", {
			If: `(<${token}>)`,
		});
		expect(allowed.status).toBe(201);
		expect(storage.listKeys(defaultConnection.id)).toHaveLength(1);

		const unlocked = await app.request(path, {
			method: "UNLOCK",
			headers: lockHeaders({ "Lock-Token": `<${token}>` }),
		});
		expect(unlocked.status).toBe(204);
		expect(await unlocked.text()).toBe("");

		const afterUnlock = await putRequest(path, "after-unlock");
		expect(afterUnlock.status).toBe(204);
		expect(await afterUnlock.text()).toBe("");
	});

	it("目录锁经写锁门阻止子路径写入，带 Lock-Token 放行", async () => {
		const dirPath = `/webdav/${testRootName}`;
		const childPath = `/webdav/${testRootName}/nested.txt`;
		const lockRes = await app.request(dirPath, {
			method: "LOCK",
			headers: lockHeaders({ Timeout: "Second-300" }),
		});
		expect(lockRes.status).toBe(200);
		const token = (lockRes.headers.get("lock-token") ?? "").slice(1, -1);

		const blocked = await putRequest(childPath, "blocked");
		expect(blocked.status).toBe(423);
		expect(await blocked.text()).toBe("资源已被锁定");
		expect(storage.listKeys(defaultConnection.id)).toEqual([]);

		const allowed = await putRequest(childPath, "allowed", {
			"Lock-Token": `<${token}>`,
		});
		expect(allowed.status).toBe(201);
		expect(storage.listKeys(defaultConnection.id)).toHaveLength(1);
	});

	it("空白等价路径与规范化：LOCK 后空格写法 PUT/COPY/MOVE 同样 423，带令牌放行，解锁后可写", async () => {
		const base = `/webdav/${testRootName}`;
		const canonical = `${base}/space.txt`;
		const trailingSpace = `${base}/space.txt%20`;
		const leadingSpace = `${base}/%20space.txt`;
		expect((await putRequest(canonical, "v1")).status).toBe(201);
		expect((await putRequest(`${base}/copy-src.txt`, "copy-src")).status).toBe(
			201,
		);
		expect((await putRequest(`${base}/move-src.txt`, "move-src")).status).toBe(
			201,
		);

		// 路径解析与节点匹配同源：空格写法命中既有节点。
		const getSpace = await app.request(trailingSpace, {
			method: "GET",
			headers: lockHeaders(),
		});
		expect(getSpace.status).toBe(200);
		expect(await getSpace.text()).toBe("v1");
		const propfindSpace = await app.request(trailingSpace, {
			method: "PROPFIND",
			headers: lockHeaders({ Depth: "0" }),
		});
		expect(propfindSpace.status).toBe(207);
		expect(await propfindSpace.text()).toContain(
			"<D:displayname>space.txt</D:displayname>",
		);

		const lockRes = await app.request(canonical, {
			method: "LOCK",
			headers: lockHeaders({ Timeout: "Second-300" }),
		});
		expect(lockRes.status).toBe(200);
		const token = (lockRes.headers.get("lock-token") ?? "").slice(1, -1);
		const auditBefore = (
			await db.select().from(auditLogs).where(eq(auditLogs.actorId, testUserId))
		).length;

		// 空格写法无令牌 PUT → 423，不覆盖原内容、不写审计。
		const blockedPut = await putRequest(trailingSpace, "blocked");
		expect(blockedPut.status).toBe(423);
		expect(await blockedPut.text()).toBe("资源已被锁定");
		expect(
			await (
				await app.request(canonical, {
					method: "GET",
					headers: lockHeaders(),
				})
			).text(),
		).toBe("v1");
		expect(
			(
				await db
					.select()
					.from(auditLogs)
					.where(eq(auditLogs.actorId, testUserId))
			).length,
		).toBe(auditBefore);

		// COPY/MOVE 目标为空格写法 → 423，源与目标都不变。
		for (const [method, source] of [
			["COPY", `${base}/copy-src.txt`],
			["MOVE", `${base}/move-src.txt`],
		] as const) {
			const blocked = await app.request(source, {
				method,
				headers: lockHeaders({ Destination: trailingSpace }),
			});
			expect(blocked.status).toBe(423);
			expect(await blocked.text()).toBe("资源已被锁定");
		}
		expect(
			(
				await app.request(`${base}/copy-src.txt`, {
					method: "GET",
					headers: lockHeaders(),
				})
			).status,
		).toBe(200);
		expect(
			(
				await app.request(`${base}/move-src.txt`, {
					method: "GET",
					headers: lockHeaders(),
				})
			).status,
		).toBe(200);

		// 带有效 If / Lock-Token：空格写法正常覆盖、复制、移动。
		const allowedPut = await putRequest(trailingSpace, "v2", {
			If: `(<${token}>)`,
		});
		expect(allowedPut.status).toBe(204);
		const readCanonical = async () =>
			(
				await app.request(canonical, {
					method: "GET",
					headers: lockHeaders(),
				})
			).text();
		expect(await readCanonical()).toBe("v2");

		const allowedCopy = await app.request(`${base}/copy-src.txt`, {
			method: "COPY",
			headers: lockHeaders({
				Destination: trailingSpace,
				If: `(<${token}>)`,
			}),
		});
		expect(allowedCopy.status).toBe(204);
		expect(await readCanonical()).toBe("copy-src");

		const allowedMove = await app.request(`${base}/move-src.txt`, {
			method: "MOVE",
			headers: lockHeaders({
				Destination: leadingSpace,
				"Lock-Token": `<${token}>`,
			}),
		});
		expect(allowedMove.status).toBe(204);
		expect(await readCanonical()).toBe("move-src");
		expect(
			(
				await app.request(`${base}/move-src.txt`, {
					method: "GET",
					headers: lockHeaders(),
				})
			).status,
		).toBe(404);

		// 解锁后空格写法写入成功。
		const unlocked = await app.request(canonical, {
			method: "UNLOCK",
			headers: lockHeaders({ "Lock-Token": `<${token}>` }),
		});
		expect(unlocked.status).toBe(204);
		const afterUnlock = await putRequest(trailingSpace, "after-unlock");
		expect(afterUnlock.status).toBe(204);
		expect(await readCanonical()).toBe("after-unlock");
	});
});
