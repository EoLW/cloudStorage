import "../src/load-env";

import { randomUUID } from "node:crypto";
import type {
	Context as ApiContext,
	RedisPort,
} from "@cloudstorage/api/context";
import { authRouter } from "@cloudstorage/api/routers/auth";
import {
	applyCookieSecure,
	createAuth,
	hashAuthPassword,
	normalizeCookieSecure,
	parseCorsOrigins,
	resolveAllowedOrigin,
	resolveCookieSecure,
} from "@cloudstorage/auth";
import {
	account,
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	inArray,
	session,
	shareLinks,
	user,
} from "@cloudstorage/db";
import { hashPassword, randomToken, sha256Hex } from "@cloudstorage/storage";
import { call } from "@orpc/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import type { Services } from "../src/services";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
} from "./helpers/memory-ports";

const TEST_SECRET = "m2-test-better-auth-secret-key-0123456789abcdef";
const TEST_ENCRYPTION_KEY = "m2-test-storage-encryption-key-0123456789";
const databaseUrl = process.env.DATABASE_URL ?? "";

function createMemoryRedisPort(): RedisPort {
	const store = new Map<string, { value: string; expiresAt?: number }>();
	const isExpired = (key: string) => {
		const entry = store.get(key);
		if (!entry) return true;
		if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
			store.delete(key);
			return true;
		}
		return false;
	};
	return {
		async ping() {
			return true;
		},
		async get(key) {
			if (isExpired(key)) return null;
			return store.get(key)?.value ?? null;
		},
		async set(key, value, options) {
			store.set(key, {
				value,
				expiresAt: options?.px ? Date.now() + options.px : undefined,
			});
		},
		async setNx(key, value, px) {
			if (!isExpired(key)) return false;
			store.set(key, { value, expiresAt: Date.now() + px });
			return true;
		},
		async del(...keys) {
			for (const key of keys) store.delete(key);
		},
		async incr(key) {
			const current = isExpired(key) ? 0 : Number(store.get(key)?.value ?? 0);
			const next = current + 1;
			store.set(key, { value: String(next) });
			return next;
		},
		async pexpire(key, ms) {
			const entry = store.get(key);
			if (entry) entry.expiresAt = Date.now() + ms;
		},
		async pttl(key) {
			if (isExpired(key)) return -2;
			const entry = store.get(key);
			if (!entry?.expiresAt) return -1;
			return Math.max(0, entry.expiresAt - Date.now());
		},
	};
}

function getSetCookies(res: Response): string[] {
	if (typeof res.headers.getSetCookie === "function") {
		return res.headers.getSetCookie();
	}
	const raw = res.headers.get("set-cookie");
	return raw ? [raw] : [];
}

function cookiePairFromSetCookie(setCookie: string): string {
	return setCookie.split(";")[0]?.trim() ?? "";
}

function hasSecureFlag(setCookie: string): boolean {
	return setCookie
		.split(";")
		.slice(1)
		.some((attr) => attr.trim().toLowerCase() === "secure");
}

function buildTestServices(
	db: Database,
	overrides: {
		CORS_ORIGIN?: string;
		COOKIE_SECURE?: string;
		NODE_ENV?: string;
	} = {},
): Services {
	const storage = createMemoryStorageService();
	const queue = createMemoryQueuePort();
	const redis = createMemoryRedisPort();
	const env: Services["env"] = {
		NODE_ENV: overrides.NODE_ENV ?? "production",
		PORT: "3000",
		WEB_PORT: "3001",
		BETTER_AUTH_SECRET: TEST_SECRET,
		CORS_ORIGIN: overrides.CORS_ORIGIN ?? "*",
		COOKIE_SECURE: overrides.COOKIE_SECURE ?? "auto",
		API_URL: "",
		API_INTERNAL_URL: "http://127.0.0.1:3000",
		DATABASE_URL: databaseUrl,
		REDIS_URL: "redis://127.0.0.1:6379",
		STORAGE_ROOT: storage.rootDir,
		STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
	};
	const auth = createAuth(env, db);
	return {
		env,
		db,
		auth,
		redis,
		redisClient: null,
		queue,
		queueConnection: null as unknown as Services["queueConnection"],
		mailer: {
			async send() {},
			async verify() {
				return { ok: true, message: "ok" };
			},
		} as unknown as Services["mailer"],
		storage,
		async close() {},
	};
}

async function withProdProcessEnv<T>(fn: () => Promise<T>): Promise<T> {
	const prev = process.env.NODE_ENV;
	process.env.NODE_ENV = "production";
	try {
		return await fn();
	} finally {
		if (prev === undefined) {
			delete process.env.NODE_ENV;
		} else {
			process.env.NODE_ENV = prev;
		}
	}
}

describe("packages/auth 去域名化辅助函数与 trustedOrigins", () => {
	it("normalizeCookieSecure 正确规范化布尔值、大小写空白与无效值", () => {
		expect(normalizeCookieSecure(true)).toBe("true");
		expect(normalizeCookieSecure(false)).toBe("false");
		expect(normalizeCookieSecure("true")).toBe("true");
		expect(normalizeCookieSecure("  TRUE  ")).toBe("true");
		expect(normalizeCookieSecure("false")).toBe("false");
		expect(normalizeCookieSecure("  False ")).toBe("false");
		expect(normalizeCookieSecure("auto")).toBe("auto");
		expect(normalizeCookieSecure(" AUTO ")).toBe("auto");
		expect(normalizeCookieSecure("invalid")).toBe("auto");
		expect(normalizeCookieSecure("")).toBe("auto");
		expect(normalizeCookieSecure(null)).toBe("auto");
		expect(normalizeCookieSecure(undefined)).toBe("auto");
	});

	it("parseCorsOrigins 区分通配/空配置与逗号白名单", () => {
		expect(parseCorsOrigins("")).toEqual({ allowAll: true, origins: [] });
		expect(parseCorsOrigins("   ")).toEqual({ allowAll: true, origins: [] });
		expect(parseCorsOrigins("*")).toEqual({ allowAll: true, origins: [] });
		expect(parseCorsOrigins(null)).toEqual({ allowAll: true, origins: [] });
		expect(parseCorsOrigins(undefined)).toEqual({
			allowAll: true,
			origins: [],
		});

		expect(
			parseCorsOrigins(
				"https://a.example, https://b.example , , https://a.example",
			),
		).toEqual({
			allowAll: false,
			origins: ["https://a.example", "https://b.example"],
		});
	});

	it("resolveAllowedOrigin 拒绝空值与 null，通配模式回显 Origin，白名单严格匹配", () => {
		expect(resolveAllowedOrigin("", "*")).toBeNull();
		expect(resolveAllowedOrigin("   ", "*")).toBeNull();
		expect(resolveAllowedOrigin("null", "*")).toBeNull();
		expect(resolveAllowedOrigin("NULL", "")).toBeNull();
		expect(resolveAllowedOrigin(null, "*")).toBeNull();
		expect(resolveAllowedOrigin(undefined, "")).toBeNull();

		expect(resolveAllowedOrigin("http://192.168.1.5:3001", "")).toBe(
			"http://192.168.1.5:3001",
		);
		expect(resolveAllowedOrigin("https://drive.example.com", "*")).toBe(
			"https://drive.example.com",
		);

		const whitelist = "https://a.example, https://b.example";
		expect(resolveAllowedOrigin("https://a.example", whitelist)).toBe(
			"https://a.example",
		);
		expect(resolveAllowedOrigin("https://b.example", whitelist)).toBe(
			"https://b.example",
		);
		expect(resolveAllowedOrigin("https://evil.example", whitelist)).toBeNull();
		expect(resolveAllowedOrigin("null", whitelist)).toBeNull();
	});

	it("resolveCookieSecure 正确处理 true、false 与 auto（https / X-Forwarded-Proto）", () => {
		const plainHttp = new Request("http://192.168.1.5:3000/rpc/auth/login");
		const directHttps = new Request("https://drive.example.com/rpc/auth/login");
		const proxiedHttps = new Request("http://127.0.0.1:3000/rpc/auth/login", {
			headers: { "X-Forwarded-Proto": "https" },
		});
		const proxiedMultiProto = new Request(
			"http://127.0.0.1:3000/rpc/auth/login",
			{
				headers: { "X-Forwarded-Proto": "http, HTTPS" },
			},
		);
		const proxiedHttpOnly = new Request(
			"http://127.0.0.1:3000/rpc/auth/login",
			{
				headers: { "X-Forwarded-Proto": "http" },
			},
		);

		expect(resolveCookieSecure(plainHttp, "true")).toBe(true);
		expect(resolveCookieSecure(plainHttp, true)).toBe(true);
		expect(resolveCookieSecure(directHttps, "false")).toBe(false);
		expect(resolveCookieSecure(proxiedHttps, false)).toBe(false);

		expect(resolveCookieSecure(plainHttp, "auto")).toBe(false);
		expect(resolveCookieSecure(directHttps, "auto")).toBe(true);
		expect(resolveCookieSecure(proxiedHttps, "auto")).toBe(true);
		expect(resolveCookieSecure(proxiedMultiProto, "auto")).toBe(true);
		expect(resolveCookieSecure(proxiedHttpOnly, "auto")).toBe(false);
		expect(resolveCookieSecure(proxiedHttps, undefined)).toBe(true);
	});

	it("applyCookieSecure 保留属性并准确剥离或附加 Secure", () => {
		const raw =
			"better-auth.session_token=tok123; Path=/; Max-Age=3600; HttpOnly; SameSite=Lax";
		expect(applyCookieSecure(raw, false)).toBe(raw);
		expect(applyCookieSecure(raw, true)).toBe(`${raw}; Secure`);

		const alreadySecure =
			"better-auth.session_token=tok123; Path=/; secure; HttpOnly; SameSite=Lax";
		expect(applyCookieSecure(alreadySecure, false)).toBe(
			"better-auth.session_token=tok123; Path=/; HttpOnly; SameSite=Lax",
		);
		expect(applyCookieSecure(alreadySecure, true)).toBe(
			"better-auth.session_token=tok123; Path=/; HttpOnly; SameSite=Lax; Secure",
		);
		expect(applyCookieSecure("", true)).toBe("");
	});

	it("createAuth trustedOrigins 与 useSecureCookies 在无 BETTER_AUTH_URL 与生产 HTTP 模式下工作", async () => {
		const lazyDb = createDb({
			DATABASE_URL:
				"postgresql://postgres:postgres@127.0.0.1:5432/cloudstorage",
		});
		try {
			await withProdProcessEnv(async () => {
				const wildcardAuth = createAuth(
					{
						BETTER_AUTH_SECRET: TEST_SECRET,
						CORS_ORIGIN: "*",
						COOKIE_SECURE: "auto",
						NODE_ENV: "production",
					},
					lazyDb,
				);

				const trustedFn = wildcardAuth.options.trustedOrigins;
				expect(typeof trustedFn).toBe("function");
				if (typeof trustedFn === "function") {
					expect(await trustedFn(undefined)).toEqual([]);
					expect(
						await trustedFn(
							new Request("http://127.0.0.1:3000/rpc/auth/login", {
								headers: {
									Origin: "http://192.168.1.20:3001",
									Referer: "http://192.168.1.20:3001/login",
								},
							}),
						),
					).toEqual(["http://192.168.1.20:3001"]);
					expect(
						await trustedFn(
							new Request("http://127.0.0.1:3000/rpc/auth/login", {
								headers: {
									Referer: "https://lan.example:8443/settings",
								},
							}),
						),
					).toEqual(["https://lan.example:8443"]);
					expect(
						await trustedFn(
							new Request("http://127.0.0.1:3000/rpc/auth/login", {
								headers: { Origin: "null" },
							}),
						),
					).toEqual([]);
				}

				const wildcardCtx = await wildcardAuth.$context;
				expect(wildcardCtx.authCookies.sessionToken.name).toBe(
					"better-auth.session_token",
				);
				expect(wildcardCtx.trustedOrigins).toEqual([]);
				// Vitest sets VITEST=true so Better Auth defaults skipOriginCheck=true; enable it to verify originCheckMiddleware
				wildcardCtx.skipOriginCheck = false;

				const allowedWildcardRes = await wildcardAuth.handler(
					new Request("http://127.0.0.1:3000/api/auth/sign-out", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Origin: "http://192.168.1.20:3001",
							Cookie: "better-auth.session_token=dummy",
							"X-Forwarded-For": "10.0.0.1",
						},
						body: JSON.stringify({}),
					}),
				);
				expect(allowedWildcardRes.status).not.toBe(403);

				const nullOriginRes = await wildcardAuth.handler(
					new Request("http://127.0.0.1:3000/api/auth/sign-out", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Origin: "null",
							Cookie: "better-auth.session_token=dummy",
							"X-Forwarded-For": "10.0.0.2",
						},
						body: JSON.stringify({}),
					}),
				);
				expect(nullOriginRes.status).toBe(403);

				const whitelistAuth = createAuth(
					{
						BETTER_AUTH_SECRET: TEST_SECRET,
						CORS_ORIGIN: "https://a.example, https://b.example",
						COOKIE_SECURE: "true",
						NODE_ENV: "production",
					},
					lazyDb,
				);
				const whitelistFn = whitelistAuth.options.trustedOrigins;
				if (typeof whitelistFn === "function") {
					expect(
						await whitelistFn(
							new Request("http://127.0.0.1:3000/rpc/auth/login", {
								headers: { Origin: "https://evil.example" },
							}),
						),
					).toEqual(["https://a.example", "https://b.example"]);
				}

				const whitelistCtx = await whitelistAuth.$context;
				expect(whitelistCtx.authCookies.sessionToken.name).toBe(
					"__Secure-better-auth.session_token",
				);
				whitelistCtx.skipOriginCheck = false;
				expect(await whitelistCtx.isTrustedOrigin("https://b.example")).toBe(
					true,
				);
				expect(await whitelistCtx.isTrustedOrigin("https://evil.example")).toBe(
					false,
				);

				const allowedWhitelistRes = await whitelistAuth.handler(
					new Request("http://127.0.0.1:3000/api/auth/sign-out", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Origin: "https://b.example",
							Cookie: "better-auth.session_token=dummy",
							"X-Forwarded-For": "10.0.0.3",
						},
						body: JSON.stringify({}),
					}),
				);
				expect(allowedWhitelistRes.status).not.toBe(403);

				const blockedWhitelistRes = await whitelistAuth.handler(
					new Request("http://127.0.0.1:3000/api/auth/sign-out", {
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Origin: "https://evil.example",
							Cookie: "better-auth.session_token=dummy",
							"X-Forwarded-For": "10.0.0.4",
						},
						body: JSON.stringify({}),
					}),
				);
				expect(blockedWhitelistRes.status).toBe(403);
			});
		} finally {
			await (lazyDb.$client as { end?: () => Promise<void> }).end?.();
		}
	});
});

describe.skipIf(!databaseUrl)(
	"HTTP 去域名化契约：/api/auth/* 404、CORS 策略与 COOKIE_SECURE",
	() => {
		let db: Database;
		let testUserId: string;
		let testEmail: string;
		let testUsername: string;
		let currentPassword: string;
		let testNodeId: string;
		let testShareId: string;
		let testShareToken: string;
		const sharePassword = "SharePassword123!";
		const trackedUserIds: string[] = [];
		const trackedNodeIds: string[] = [];
		const trackedShareIds: string[] = [];

		beforeAll(async () => {
			db = createDb({ DATABASE_URL: databaseUrl });
			const suffix = randomUUID().replace(/-/g, "").slice(0, 10);
			testUserId = `usr_m2_${suffix}`;
			testEmail = `m2-${suffix}@example.test`;
			testUsername = `m2user_${suffix}`;
			currentPassword = `InitPass_${suffix}!`;
			const now = new Date();

			await db.insert(user).values({
				id: testUserId,
				name: "M2 Contract User",
				email: testEmail,
				emailVerified: true,
				username: testUsername,
				displayUsername: testUsername,
				role: "admin",
				mustChangePassword: false,
				disabled: false,
				createdAt: now,
				updatedAt: now,
			});
			trackedUserIds.push(testUserId);

			await db.insert(account).values({
				id: `acc_m2_${suffix}`,
				accountId: testUserId,
				providerId: "credential",
				userId: testUserId,
				password: await hashAuthPassword(currentPassword),
				createdAt: now,
				updatedAt: now,
			});

			testNodeId = `node_m2_${suffix}`;
			await db.insert(driveNodes).values({
				id: testNodeId,
				parentId: null,
				parentKey: `m2_root_${suffix}`,
				name: `m2-share-${suffix}.txt`,
				nameNormalized: `m2-share-${suffix}.txt_${testNodeId}`,
				type: "file",
				size: 12,
				mimeType: "text/plain",
				extension: ".txt",
				createdAt: now,
				updatedAt: now,
			});
			trackedNodeIds.push(testNodeId);

			testShareId = `share_m2_${suffix}`;
			testShareToken = randomToken(32);
			await db.insert(shareLinks).values({
				id: testShareId,
				nodeId: testNodeId,
				tokenHash: sha256Hex(testShareToken),
				passwordHash: await hashPassword(sharePassword),
				passwordFingerprint: "m2fp",
				createdAt: now,
				updatedAt: now,
			});
			trackedShareIds.push(testShareId);
		});

		afterEach(async () => {
			if (trackedUserIds.length) {
				await db.delete(session).where(inArray(session.userId, trackedUserIds));
				await db
					.delete(auditLogs)
					.where(inArray(auditLogs.actorId, trackedUserIds));
			}
		});

		afterAll(async () => {
			if (trackedShareIds.length) {
				await db
					.delete(shareLinks)
					.where(inArray(shareLinks.id, trackedShareIds));
			}
			if (trackedNodeIds.length) {
				await db
					.delete(driveNodes)
					.where(inArray(driveNodes.id, trackedNodeIds));
			}
			if (trackedUserIds.length) {
				await db.delete(session).where(inArray(session.userId, trackedUserIds));
				await db.delete(account).where(inArray(account.userId, trackedUserIds));
				await db.delete(user).where(inArray(user.id, trackedUserIds));
			}
			await (db.$client as { end?: () => Promise<void> }).end?.();
		});

		it("所有 /api/auth/* 直连 HTTP 路由均返回 404", async () => {
			const deps = buildTestServices(db);
			const app = createApp(deps);

			const getSession = await app.request("/api/auth/session", {
				method: "GET",
			});
			expect(getSession.status).toBe(404);

			const postSignIn = await app.request("/api/auth/sign-in/email", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ email: testEmail, password: currentPassword }),
			});
			expect(postSignIn.status).toBe(404);

			const getOk = await app.request("/api/auth/ok", { method: "GET" });
			expect(getOk.status).toBe(404);
		});

		it("CORS_ORIGIN 为空或 * 时动态回显 Origin、保持 credentials: true，并忽略缺失/null Origin", async () => {
			for (const corsConfig of ["", "*"]) {
				const deps = buildTestServices(db, { CORS_ORIGIN: corsConfig });
				const app = createApp(deps);

				const preflight = await app.request("/rpc/auth/login", {
					method: "OPTIONS",
					headers: {
						Origin: "http://192.168.1.5:3001",
						"Access-Control-Request-Method": "POST",
						"Access-Control-Request-Headers": "Content-Type",
					},
				});
				expect(preflight.status).toBe(204);
				expect(preflight.headers.get("access-control-allow-origin")).toBe(
					"http://192.168.1.5:3001",
				);
				expect(preflight.headers.get("access-control-allow-credentials")).toBe(
					"true",
				);
				expect(preflight.headers.get("vary")).toContain("Origin");

				const postAllowed = await app.request("/rpc/auth/session", {
					method: "POST",
					headers: {
						Origin: "https://lan.example:8443",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ json: null }),
				});
				expect(postAllowed.status).toBe(200);
				expect(postAllowed.headers.get("access-control-allow-origin")).toBe(
					"https://lan.example:8443",
				);
				expect(
					postAllowed.headers.get("access-control-allow-credentials"),
				).toBe("true");
				expect(postAllowed.headers.get("vary")).toContain("Origin");

				const noOrigin = await app.request("/rpc/auth/session", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ json: null }),
				});
				expect(noOrigin.headers.get("access-control-allow-origin")).toBeNull();

				const nullOrigin = await app.request("/rpc/auth/session", {
					method: "POST",
					headers: {
						Origin: "null",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ json: null }),
				});
				expect(
					nullOrigin.headers.get("access-control-allow-origin"),
				).toBeNull();
			}
		});

		it("CORS_ORIGIN 为逗号分隔白名单时严格去空白匹配并拦截非白名单来源", async () => {
			const deps = buildTestServices(db, {
				CORS_ORIGIN: "https://a.example, https://b.example",
			});
			const app = createApp(deps);

			const allowedPreflight = await app.request("/rpc/auth/login", {
				method: "OPTIONS",
				headers: {
					Origin: "https://b.example",
					"Access-Control-Request-Method": "POST",
				},
			});
			expect(allowedPreflight.status).toBe(204);
			expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe(
				"https://b.example",
			);
			expect(
				allowedPreflight.headers.get("access-control-allow-credentials"),
			).toBe("true");

			const allowedPost = await app.request("/rpc/auth/session", {
				method: "POST",
				headers: {
					Origin: "https://a.example",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ json: null }),
			});
			expect(allowedPost.status).toBe(200);
			expect(allowedPost.headers.get("access-control-allow-origin")).toBe(
				"https://a.example",
			);

			const blockedPreflight = await app.request("/rpc/auth/login", {
				method: "OPTIONS",
				headers: {
					Origin: "https://evil.example",
					"Access-Control-Request-Method": "POST",
				},
			});
			expect(blockedPreflight.status).toBe(204);
			expect(
				blockedPreflight.headers.get("access-control-allow-origin"),
			).toBeNull();

			const blockedPost = await app.request("/rpc/auth/session", {
				method: "POST",
				headers: {
					Origin: "https://evil.example",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ json: null }),
			});
			expect(blockedPost.status).toBe(200);
			expect(blockedPost.headers.get("access-control-allow-origin")).toBeNull();
		});

		it("分片请求的租约头在 CORS 预检中被放行", async () => {
			const deps = buildTestServices(db, { CORS_ORIGIN: "*" });
			const app = createApp(deps);

			const preflight = await app.request(
				"/data/uploads/upl_probe/chunks?offset=0",
				{
					method: "OPTIONS",
					headers: {
						Origin: "http://192.168.1.5:3001",
						"Access-Control-Request-Method": "POST",
						"Access-Control-Request-Headers":
							"content-type,x-chunk-checksum,x-upload-lease",
					},
				},
			);
			expect(preflight.status).toBe(204);
			expect(
				preflight.headers.get("access-control-allow-headers")?.toLowerCase(),
			).toContain("x-upload-lease");
		});

		it("COOKIE_SECURE=auto 在 NODE_ENV=production 明文 HTTP 下不生成 __Secure- 前缀并完整跑通 login -> session -> changePassword -> logout", async () => {
			await withProdProcessEnv(async () => {
				const deps = buildTestServices(db, {
					NODE_ENV: "production",
					COOKIE_SECURE: "auto",
					CORS_ORIGIN: "*",
				});
				const app = createApp(deps);

				// 1. 明文 HTTP 登录：不附带 Secure 且不使用 __Secure- 前缀
				const loginRes = await app.request(
					"http://192.168.1.5:3000/rpc/auth/login",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Origin: "http://192.168.1.5:3001",
						},
						body: JSON.stringify({
							json: { identifier: testUsername, password: currentPassword },
						}),
					},
				);
				expect(loginRes.status).toBe(200);
				expect(loginRes.headers.get("access-control-allow-origin")).toBe(
					"http://192.168.1.5:3001",
				);
				const loginCookies = getSetCookies(loginRes);
				expect(loginCookies.length).toBeGreaterThan(0);
				const sessionSetCookie = loginCookies.find((c) =>
					c.startsWith("better-auth.session_token="),
				);
				expect(sessionSetCookie).toBeDefined();
				expect(
					loginCookies.some((c) =>
						c.startsWith("__Secure-better-auth.session_token="),
					),
				).toBe(false);
				expect(hasSecureFlag(sessionSetCookie ?? "")).toBe(false);

				const cookieHeader = cookiePairFromSetCookie(sessionSetCookie ?? "");

				// 2. 使用该 Cookie 在明文 HTTP 查询 session
				const sessionRes = await app.request(
					"http://192.168.1.5:3000/rpc/auth/session",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Cookie: cookieHeader,
						},
						body: JSON.stringify({ json: null }),
					},
				);
				expect(sessionRes.status).toBe(200);
				const sessionBody = (await sessionRes.json()) as {
					json: { user: { id: string; email: string } } | null;
				};
				expect(sessionBody.json?.user.id).toBe(testUserId);
				expect(sessionBody.json?.user.email).toBe(testEmail);

				// 3. 修改密码：响应 Set-Cookie 仍无 __Secure- 且无 Secure
				const nextPassword = `NextPass_${randomUUID().slice(0, 8)}!`;
				const changeRes = await app.request(
					"http://192.168.1.5:3000/rpc/auth/changePassword",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Cookie: cookieHeader,
						},
						body: JSON.stringify({
							json: {
								currentPassword,
								newPassword: nextPassword,
							},
						}),
					},
				);
				expect(changeRes.status).toBe(200);
				currentPassword = nextPassword;
				const changeCookies = getSetCookies(changeRes);
				const rotatedCookie = changeCookies.find((c) =>
					c.startsWith("better-auth.session_token="),
				);
				expect(rotatedCookie).toBeDefined();
				expect(hasSecureFlag(rotatedCookie ?? "")).toBe(false);
				const activeCookieHeader = cookiePairFromSetCookie(
					rotatedCookie ?? sessionSetCookie ?? "",
				);

				// 4. 登出：清理 Cookie 且无 Secure
				const logoutRes = await app.request(
					"http://192.168.1.5:3000/rpc/auth/logout",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							Cookie: activeCookieHeader,
						},
						body: JSON.stringify({ json: null }),
					},
				);
				expect(logoutRes.status).toBe(200);
				const logoutCookies = getSetCookies(logoutRes);
				const clearedCookie = logoutCookies.find((c) =>
					c.startsWith("better-auth.session_token="),
				);
				expect(clearedCookie).toBeDefined();
				expect(hasSecureFlag(clearedCookie ?? "")).toBe(false);
			});
		});

		it("COOKIE_SECURE 三种模式在 https: 与 X-Forwarded-Proto: https 下正确控制 Secure 属性", async () => {
			await withProdProcessEnv(async () => {
				// auto + direct https:// -> Secure
				const autoApp = createApp(
					buildTestServices(db, {
						NODE_ENV: "production",
						COOKIE_SECURE: "auto",
					}),
				);
				const httpsLogin = await autoApp.request(
					"https://drive.example.com/rpc/auth/login",
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							json: { identifier: testUsername, password: currentPassword },
						}),
					},
				);
				expect(httpsLogin.status).toBe(200);
				const httpsCookie = getSetCookies(httpsLogin).find((c) =>
					c.startsWith("better-auth.session_token="),
				);
				expect(httpsCookie).toBeDefined();
				expect(hasSecureFlag(httpsCookie ?? "")).toBe(true);

				// auto + http:// + X-Forwarded-Proto: http, HTTPS -> Secure
				const xfpLogin = await autoApp.request(
					"http://127.0.0.1:3000/rpc/auth/login",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Forwarded-Proto": "http, HTTPS",
						},
						body: JSON.stringify({
							json: { identifier: testUsername, password: currentPassword },
						}),
					},
				);
				expect(xfpLogin.status).toBe(200);
				const xfpCookie = getSetCookies(xfpLogin).find((c) =>
					c.startsWith("better-auth.session_token="),
				);
				expect(xfpCookie).toBeDefined();
				expect(hasSecureFlag(xfpCookie ?? "")).toBe(true);

				// COOKIE_SECURE=false + https:// + X-Forwarded-Proto: https -> 无 Secure
				const falseApp = createApp(
					buildTestServices(db, {
						NODE_ENV: "production",
						COOKIE_SECURE: "false",
					}),
				);
				const falseLogin = await falseApp.request(
					"https://drive.example.com/rpc/auth/login",
					{
						method: "POST",
						headers: {
							"Content-Type": "application/json",
							"X-Forwarded-Proto": "https",
						},
						body: JSON.stringify({
							json: { identifier: testUsername, password: currentPassword },
						}),
					},
				);
				expect(falseLogin.status).toBe(200);
				const falseCookie = getSetCookies(falseLogin).find((c) =>
					c.startsWith("better-auth.session_token="),
				);
				expect(falseCookie).toBeDefined();
				expect(hasSecureFlag(falseCookie ?? "")).toBe(false);

				// COOKIE_SECURE=true + http:// -> __Secure- 前缀且强制 Secure
				const trueApp = createApp(
					buildTestServices(db, {
						NODE_ENV: "production",
						COOKIE_SECURE: "true",
					}),
				);
				const trueLogin = await trueApp.request(
					"http://127.0.0.1:3000/rpc/auth/login",
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							json: { identifier: testUsername, password: currentPassword },
						}),
					},
				);
				expect(trueLogin.status).toBe(200);
				const trueCookie = getSetCookies(trueLogin).find((c) =>
					c.startsWith("__Secure-better-auth.session_token="),
				);
				expect(trueCookie).toBeDefined();
				expect(hasSecureFlag(trueCookie ?? "")).toBe(true);
			});
		});

		it("publicShares.unlock 发出的 share_sess_* Cookie 遵循 COOKIE_SECURE", async () => {
			const autoApp = createApp(
				buildTestServices(db, {
					NODE_ENV: "production",
					COOKIE_SECURE: "auto",
				}),
			);

			const httpUnlock = await autoApp.request(
				"http://192.168.1.5:3000/rpc/publicShares/unlock",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						json: { token: testShareToken, password: sharePassword },
					}),
				},
			);
			expect(httpUnlock.status).toBe(200);
			const httpShareCookie = getSetCookies(httpUnlock).find((c) =>
				c.startsWith(`share_sess_${testShareId}=`),
			);
			expect(httpShareCookie).toBeDefined();
			expect(hasSecureFlag(httpShareCookie ?? "")).toBe(false);

			const xfpUnlock = await autoApp.request(
				"http://127.0.0.1:3000/rpc/publicShares/unlock",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Forwarded-Proto": "https",
					},
					body: JSON.stringify({
						json: { token: testShareToken, password: sharePassword },
					}),
				},
			);
			expect(xfpUnlock.status).toBe(200);
			const xfpShareCookie = getSetCookies(xfpUnlock).find((c) =>
				c.startsWith(`share_sess_${testShareId}=`),
			);
			expect(xfpShareCookie).toBeDefined();
			expect(hasSecureFlag(xfpShareCookie ?? "")).toBe(true);

			const falseApp = createApp(
				buildTestServices(db, {
					NODE_ENV: "production",
					COOKIE_SECURE: "false",
				}),
			);
			const falseUnlock = await falseApp.request(
				"https://drive.example.com/rpc/publicShares/unlock",
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						json: { token: testShareToken, password: sharePassword },
					}),
				},
			);
			expect(falseUnlock.status).toBe(200);
			const falseShareCookie = getSetCookies(falseUnlock).find((c) =>
				c.startsWith(`share_sess_${testShareId}=`),
			);
			expect(falseShareCookie).toBeDefined();
			expect(hasSecureFlag(falseShareCookie ?? "")).toBe(false);
		});

		it("authRouter.logout catch 回退分支按 requestSecure 与 COOKIE_SECURE 生成清理 Cookie", async () => {
			const makeContext = (
				cookies: string[],
				opts: { requestSecure: boolean; cookieSecure: string },
			): ApiContext => ({
				db,
				auth: {
					api: {
						signOut: async () => {
							throw new Error("simulated signOut failure");
						},
					},
				} as unknown as ApiContext["auth"],
				session: {
					user: { id: testUserId, email: testEmail, name: "M2" },
					session: { id: "sess_fallback", userId: testUserId },
				} as unknown as NonNullable<ApiContext["session"]>,
				user: {
					id: testUserId,
					name: "M2",
					email: testEmail,
					emailVerified: true,
					username: testUsername,
					displayUsername: testUsername,
					role: "admin",
					mustChangePassword: false,
					disabled: false,
					createdAt: new Date().toISOString(),
					updatedAt: new Date().toISOString(),
				},
				requestHeaders: new Headers(),
				requestSecure: opts.requestSecure,
				setCookie: (cookie) => cookies.push(cookie),
				ip: "127.0.0.1",
				requestId: "req_logout_fallback",
				env: {
					BETTER_AUTH_SECRET: TEST_SECRET,
					STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
					NODE_ENV: "production",
					COOKIE_SECURE: opts.cookieSecure,
				},
				storage: createMemoryStorageService(),
				queue: createMemoryQueuePort(),
				mailer: {
					async send() {},
					async verify() {
						return { ok: true, message: "ok" };
					},
				},
				redis: null,
				now: () => new Date(),
			});

			const httpCookies: string[] = [];
			await call(authRouter.logout, undefined, {
				context: makeContext(httpCookies, {
					requestSecure: false,
					cookieSecure: "auto",
				}),
			});
			expect(httpCookies[0]).toBe(
				"better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
			);

			const httpsCookies: string[] = [];
			await call(authRouter.logout, undefined, {
				context: makeContext(httpsCookies, {
					requestSecure: true,
					cookieSecure: "auto",
				}),
			});
			expect(httpsCookies[0]).toBe(
				"better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure",
			);

			const strictCookies: string[] = [];
			await call(authRouter.logout, undefined, {
				context: makeContext(strictCookies, {
					requestSecure: true,
					cookieSecure: "true",
				}),
			});
			expect(strictCookies[0]).toBe(
				"__Secure-better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure",
			);
		});
	},
);
