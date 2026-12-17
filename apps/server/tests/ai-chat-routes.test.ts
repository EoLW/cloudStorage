import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	AI_CONFIG_SETTING_KEY,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	createAiModule,
	type FetchLike,
} from "@cloudstorage/api/ai";
import type { RedisPort } from "@cloudstorage/api/context";
import { createAuth, hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	aiChatSessions,
	appSettings,
	createDb,
	type Database,
	driveNodes,
	eq,
	objectPlacements,
	type StorageConnectionRow,
	shareLinks,
	storageConnections,
	user,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import { createApp } from "../src/app";
import type { Services } from "../src/services";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const TEST_SECRET = "ai-chat-routes-test-better-auth-secret-0123456789";
const TEST_ENCRYPTION_KEY = "ai-chat-routes-test-encryption-key-0123";
const TEST_PASSWORD = "AiRoutes!123";

function resolveDatabaseUrl(): string {
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	const envPath = resolve(import.meta.dirname, "../../../.env");
	if (existsSync(envPath)) {
		const text = readFileSync(envPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^DATABASE_URL=(.*)$/);
			if (match?.[1]) return match[1].trim().replace(/^["']|["']$/g, "");
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行 AI 路由与 SSE 测试");
}

function makeSparseVector(weights: Record<number, number>): number[] {
	const vec = Array.from({ length: AI_EMBEDDING_COLUMN_DIMENSIONS }, () => 0);
	let normSq = 0;
	for (const [idxStr, val] of Object.entries(weights)) {
		const idx = Number(idxStr);
		vec[idx] = val;
		normSq += val * val;
	}
	const norm = Math.sqrt(normSq);
	if (norm > 0) {
		for (const idxStr of Object.keys(weights)) {
			const idx = Number(idxStr);
			vec[idx] = (vec[idx] ?? 0) / norm;
		}
	}
	return vec;
}

const memoryRedis: RedisPort = {
	async ping() {
		return true;
	},
	async get() {
		return null;
	},
	async set() {},
	async setNx() {
		return true;
	},
	async del() {},
	async incr() {
		return 1;
	},
	async pexpire() {},
	async pttl() {
		return -1;
	},
};

function parseSseFrames(raw: string): {
	comments: string[];
	events: Array<{ event: string; data: Record<string, unknown> }>;
} {
	const comments: string[] = [];
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	for (const block of raw.split("\n\n")) {
		const trimmed = block.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith(":")) {
			comments.push(trimmed);
			continue;
		}
		let event = "";
		const dataLines: string[] = [];
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("event:")) {
				event = line.slice(6).trim();
			} else if (line.startsWith("data:")) {
				dataLines.push(line.slice(5).trim());
			}
		}
		if (event && dataLines.length > 0) {
			events.push({
				event,
				data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
			});
		}
	}
	return { comments, events };
}

describe("AI 数据面 SSE 与控制面私有会话管理（真实 PostgreSQL + Hono）", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let originalAiSetting: unknown | undefined;
	let adminAId: string;
	let adminAUsername: string;
	let adminBId: string;
	let adminBUsername: string;
	let cookieA: string;
	let cookieB: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let tempRootDir: string;
	let rootFolderId: string;
	let activeFetch: FetchLike | undefined;
	let heartbeatMs: number | undefined;
	let app: ReturnType<typeof createApp>;
	const createdNodeIds: string[] = [];

	function buildServices(): Services {
		const env = {
			NODE_ENV: "test",
			PORT: "3000",
			WEB_PORT: "3001",
			BETTER_AUTH_SECRET: TEST_SECRET,
			CORS_ORIGIN: "*",
			COOKIE_SECURE: "auto",
			API_URL: "",
			API_INTERNAL_URL: "http://127.0.0.1:3000",
			DATABASE_URL: resolveDatabaseUrl(),
			REDIS_URL: "redis://127.0.0.1:6379",
			STORAGE_ROOT: storage.rootDir,
			STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
		};
		return {
			env,
			db,
			auth: createAuth(env, db),
			redis: memoryRedis,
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
			aiFetch: (input, init) => {
				if (!activeFetch) {
					throw new Error("未设置测试 activeFetch");
				}
				return activeFetch(input, init);
			},
			aiSseHeartbeatMs: heartbeatMs,
			async close() {},
		};
	}

	async function loginAs(username: string): Promise<string> {
		const res = await app.request("http://localhost:3000/rpc/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				json: { identifier: username, password: TEST_PASSWORD },
			}),
		});
		expect(res.status).toBe(200);
		const cookies = res.headers.getSetCookie?.() ?? [];
		return cookies.map((item) => item.split(";")[0]).join("; ");
	}

	async function callRpc<T>(
		path: string,
		cookieHeader: string | null,
		input?: unknown,
	): Promise<{ status: number; body: T }> {
		const res = await app.request(`http://localhost:3000/rpc/${path}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(cookieHeader ? { cookie: cookieHeader } : {}),
			},
			body: JSON.stringify(input === undefined ? {} : { json: input }),
		});
		const parsed = (await res.json()) as { json?: T } & T;
		return {
			status: res.status,
			body: (parsed && typeof parsed === "object" && "json" in parsed
				? parsed.json
				: parsed) as T,
		};
	}

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const existingSetting = await db
			.select()
			.from(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY))
			.limit(1);
		originalAiSetting = existingSetting[0]?.value;

		const existingConn = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existingConn[0]) {
			defaultConnection = existingConn[0];
		} else {
			const now = new Date();
			const [inserted] = await db
				.insert(storageConnections)
				.values({
					id: `conn_airt_${randomUUID().replace(/-/g, "")}`,
					name: "AI 路由测试存储",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!inserted) throw new Error("创建默认测试连接失败");
			defaultConnection = inserted;
			createdDefaultConnection = true;
		}

		const tag = randomUUID().replace(/-/g, "").slice(0, 10);
		adminAId = `usr_aira_${tag}`;
		adminAUsername = `aira_${tag}`;
		adminBId = `usr_airb_${tag}`;
		adminBUsername = `airb_${tag}`;
		const now = new Date();
		const passwordHash = await hashAuthPassword(TEST_PASSWORD);

		await db.insert(user).values([
			{
				id: adminAId,
				name: "AI 路由管理员 A",
				email: `${adminAUsername}@example.test`,
				emailVerified: true,
				username: adminAUsername,
				displayUsername: adminAUsername,
				role: "admin",
				mustChangePassword: false,
				disabled: false,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: adminBId,
				name: "AI 路由管理员 B",
				email: `${adminBUsername}@example.test`,
				emailVerified: true,
				username: adminBUsername,
				displayUsername: adminBUsername,
				role: "admin",
				mustChangePassword: false,
				disabled: false,
				createdAt: now,
				updatedAt: now,
			},
		]);
		await db.insert(account).values([
			{
				id: `acc_aira_${tag}`,
				accountId: adminAId,
				providerId: "credential",
				userId: adminAId,
				password: passwordHash,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: `acc_airb_${tag}`,
				accountId: adminBId,
				providerId: "credential",
				userId: adminBId,
				password: passwordHash,
				createdAt: now,
				updatedAt: now,
			},
		]);
	});

	afterAll(async () => {
		await db.delete(user).where(eq(user.id, adminAId));
		await db.delete(user).where(eq(user.id, adminBId));
		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
		if (originalAiSetting !== undefined) {
			await db.insert(appSettings).values({
				key: AI_CONFIG_SETTING_KEY,
				value: originalAiSetting,
				updatedAt: new Date(),
			});
		}
		if (createdDefaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-airoute-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		heartbeatMs = 25;
		activeFetch = undefined;
		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
		app = createApp(buildServices());
		cookieA = await loginAs(adminAUsername);
		cookieB = await loginAs(adminBUsername);

		rootFolderId = `fld_airt_root_${randomUUID().replace(/-/g, "")}`;
		createdNodeIds.push(rootFolderId);
		const now = new Date();
		await db.insert(driveNodes).values({
			id: rootFolderId,
			parentId: null,
			parentKey: "root",
			name: `ai-routes-${rootFolderId}`,
			nameNormalized: `ai-routes-${rootFolderId}`.toLowerCase(),
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
	});

	afterEach(async () => {
		await db
			.delete(aiChatSessions)
			.where(eq(aiChatSessions.userId, adminAId))
			.catch(() => undefined);
		await db
			.delete(aiChatSessions)
			.where(eq(aiChatSessions.userId, adminBId))
			.catch(() => undefined);
		for (const nodeId of createdNodeIds.splice(0).reverse()) {
			await db
				.delete(driveNodes)
				.where(eq(driveNodes.id, nodeId))
				.catch(() => undefined);
		}
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	async function setupConfigAndFile(
		name = "guide.md",
		content = "使用 PostgreSQL 16 运行服务。",
	) {
		const mod = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			fetch: async (input, init) => {
				if (!activeFetch) throw new Error("missing activeFetch");
				return activeFetch(input, init);
			},
		});
		await mod.updateConfig({
			enabled: true,
			chat: {
				baseUrl: "http://127.0.0.1:18080/v1",
				apiKey: "sk-chat",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:18080/v1",
				apiKey: "sk-embed",
				model: "bge-m3",
				dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timeoutMs: 30_000,
			},
			retrieval: { topK: 5, minSimilarity: 0.5, maxFileSizeMb: 20 },
		});

		const folderId = `fld_airt_${randomUUID().replace(/-/g, "")}`;
		const fileId = `fil_airt_${randomUUID().replace(/-/g, "")}`;
		createdNodeIds.push(folderId, fileId);
		const now = new Date();

		await db.insert(driveNodes).values({
			id: folderId,
			parentId: rootFolderId,
			parentKey: rootFolderId,
			name: "项目文档",
			nameNormalized: "项目文档",
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});

		const buf = Buffer.from(content, "utf8");
		const key = `test-ai-routes/${fileId}/${name}`;
		await storage.adapterFor(defaultConnection).putObject(key, buf, {
			contentType: "text/markdown",
			contentLength: buf.length,
		});
		await db.insert(driveNodes).values({
			id: fileId,
			parentId: folderId,
			parentKey: folderId,
			name,
			nameNormalized: name.toLowerCase(),
			type: "file",
			size: buf.length,
			mimeType: "text/markdown",
			extension: "md",
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(objectPlacements).values({
			id: `plc_airt_${randomUUID().replace(/-/g, "")}`,
			nodeId: fileId,
			connectionId: defaultConnection.id,
			objectKey: key,
			size: buf.length,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});

		activeFetch = async (input) => {
			if (String(input).endsWith("/embeddings")) {
				return new Response(
					JSON.stringify({
						model: "bge-m3",
						data: [{ index: 0, embedding: makeSparseVector({ 0: 1 }) }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error("unexpected");
		};
		const indexed = await mod.indexNode({ nodeId: fileId, force: true });
		expect(indexed.status).toBe("ready");

		return { folderId, fileId };
	}

	it("未登录与分享访问者均被拒绝访问 POST /data/ai/chat/stream 与会话控制面接口", async () => {
		const { fileId } = await setupConfigAndFile();
		const shareToken = `share_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(shareLinks).values({
			id: `shr_${randomUUID().replace(/-/g, "")}`,
			nodeId: fileId,
			tokenHash: sha256Hex(shareToken),
			createdById: adminAId,
			createdAt: now,
			updatedAt: now,
		});

		// 1. 未登录请求 SSE 数据面
		const unauthRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ question: "你好" }),
			},
		);
		expect(unauthRes.status).toBe(401);

		// 2. 持有效分享链接 Cookie（无管理员会话）请求 SSE 数据面同样被拒绝
		const shareInfo = await app.request(
			`http://localhost:3000/data/shares/${shareToken}`,
		);
		expect(shareInfo.status).toBe(200);
		const shareRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: {
					"content-type": "application/json",
					cookie: `cloudstorage_share_${shareToken}=unlocked`,
				},
				body: JSON.stringify({ question: "你好" }),
			},
		);
		expect(shareRes.status).toBe(401);

		// 3. 未登录请求控制面会话接口
		const listAnon = await callRpc("ai/listSessions", null);
		expect(listAnon.status).toBe(401);
		const availAnon = await callRpc("ai/getChatAvailability", null);
		expect(availAnon.status).toBe(401);
	});

	it("SSE 响应头关闭代理缓冲、发送保活心跳帧，并按固定顺序输出事件", async () => {
		const { folderId } = await setupConfigAndFile();
		activeFetch = async (input) => {
			if (String(input).endsWith("/embeddings")) {
				return new Response(
					JSON.stringify({
						model: "bge-m3",
						data: [{ index: 0, embedding: makeSparseVector({ 0: 1 }) }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			const encoder = new TextEncoder();
			const stream = new ReadableStream({
				async start(controller) {
					await new Promise((r) => setTimeout(r, 80));
					controller.enqueue(
						encoder.encode(
							`data: ${JSON.stringify({
								model: "deepseek-chat",
								choices: [
									{ delta: { content: "服务使用 PostgreSQL 16 [1]。" } },
								],
							})}\n\n`,
						),
					);
					controller.enqueue(
						encoder.encode(
							`data: ${JSON.stringify({
								model: "deepseek-chat",
								choices: [],
								usage: {
									prompt_tokens: 15,
									completion_tokens: 8,
									total_tokens: 23,
								},
							})}\n\n`,
						),
					);
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				},
			});
			return new Response(stream, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		};

		const res = await app.request("http://localhost:3000/data/ai/chat/stream", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				cookie: cookieA,
			},
			body: JSON.stringify({
				question: "服务用什么数据库？",
				scopeType: "folder",
				scopeNodeId: folderId,
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe(
			"text/event-stream; charset=utf-8",
		);
		expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
		expect(res.headers.get("x-accel-buffering")).toBe("no");

		const rawText = await res.text();
		const { comments, events } = parseSseFrames(rawText);
		expect(comments.some((c) => c === ": ping")).toBe(true);

		const types = events.map((e) => e.event);
		expect(types[0]).toBe("session");
		expect(types).toContain("status");
		expect(types).toContain("citations");
		expect(types).toContain("delta");
		expect(types[types.length - 1]).toBe("done");
		expect(types.indexOf("session")).toBeLessThan(types.indexOf("status"));
		expect(types.indexOf("status")).toBeLessThan(types.indexOf("citations"));
		expect(types.indexOf("citations")).toBeLessThan(types.indexOf("delta"));
		expect(types.indexOf("delta")).toBeLessThan(types.indexOf("done"));
	});

	it("客户端中止流式请求级联取消上游模型：非空保存 aborted、零字中止不落空消息", async () => {
		const { folderId } = await setupConfigAndFile();
		let upstreamSignalAborted = false;
		let emitChunk = true;

		activeFetch = async (input, init) => {
			if (String(input).endsWith("/embeddings")) {
				return new Response(
					JSON.stringify({
						model: "bge-m3",
						data: [{ index: 0, embedding: makeSparseVector({ 0: 1 }) }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			const encoder = new TextEncoder();
			const stream = new ReadableStream({
				start(controller) {
					if (emitChunk) {
						controller.enqueue(
							encoder.encode(
								`data: ${JSON.stringify({
									model: "deepseek-chat",
									choices: [{ delta: { content: "半截流式回答 [1]" } }],
								})}\n\n`,
							),
						);
					}
					init?.signal?.addEventListener("abort", () => {
						upstreamSignalAborted = true;
						controller.error(new DOMException("Aborted", "AbortError"));
					});
				},
			});
			return new Response(stream, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		};

		// 1. 生成半截后取消流 -> 级联取消上游 & aborted 落库
		const res1 = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					question: "数据库版本是什么？",
					scopeType: "folder",
					scopeNodeId: folderId,
				}),
			},
		);
		expect(res1.status).toBe(200);
		const reader1 = res1.body?.getReader();
		expect(reader1).toBeTruthy();
		const decoder = new TextDecoder();
		let seenText = "";
		let sessionId1 = "";
		while (reader1) {
			const { value, done } = await reader1.read();
			if (done) break;
			seenText += decoder.decode(value, { stream: true });
			const parsed = parseSseFrames(seenText);
			const sessionEv = parsed.events.find((e) => e.event === "session");
			if (sessionEv) {
				sessionId1 = String(
					(sessionEv.data.session as { id?: string } | undefined)?.id ?? "",
				);
			}
			if (parsed.events.some((e) => e.event === "delta")) {
				await reader1.cancel();
				break;
			}
		}

		expect(upstreamSignalAborted).toBe(true);
		const detail1 = await callRpc<{
			messages: Array<{ status: string; content: string }>;
		}>("ai/getSession", cookieA, { sessionId: sessionId1 });
		expect(detail1.status).toBe(200);
		expect(detail1.body.messages).toHaveLength(2);
		expect(detail1.body.messages[1]?.status).toBe("aborted");
		expect(detail1.body.messages[1]?.content).toBe("半截流式回答 [1]");

		// 2. 零字中止 -> 级联取消上游 & 不写空消息
		emitChunk = false;
		upstreamSignalAborted = false;
		const res2 = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					question: "零字取消测试",
					scopeType: "folder",
					scopeNodeId: folderId,
				}),
			},
		);
		const reader2 = res2.body?.getReader();
		let seen2 = "";
		let sessionId2 = "";
		while (reader2) {
			const { value, done } = await reader2.read();
			if (done) break;
			seen2 += decoder.decode(value, { stream: true });
			const parsed = parseSseFrames(seen2);
			const sessionEv = parsed.events.find((e) => e.event === "session");
			if (sessionEv) {
				sessionId2 = String(
					(sessionEv.data.session as { id?: string } | undefined)?.id ?? "",
				);
			}
			if (
				parsed.events.some(
					(e) =>
						e.event === "status" &&
						(e.data as { stage?: string }).stage === "generating",
				)
			) {
				await reader2.cancel();
				break;
			}
		}

		expect(upstreamSignalAborted).toBe(true);
		const detail2 = await callRpc<{ messages: unknown[] }>(
			"ai/getSession",
			cookieA,
			{ sessionId: sessionId2 },
		);
		expect(detail2.status).toBe(200);
		expect(detail2.body.messages).toHaveLength(0);
	});

	it("会话私有隔离与级联删除、以及失效作用域（移入回收站或永久清除）只读锁定且绝不回退全空间", async () => {
		const { folderId, fileId } = await setupConfigAndFile();
		activeFetch = async (input) => {
			if (String(input).endsWith("/embeddings")) {
				return new Response(
					JSON.stringify({
						model: "bge-m3",
						data: [{ index: 0, embedding: makeSparseVector({ 0: 1 }) }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			const encoder = new TextEncoder();
			return new Response(
				new ReadableStream({
					start(c) {
						c.enqueue(
							encoder.encode(
								`data: ${JSON.stringify({
									model: "deepseek-chat",
									choices: [{ delta: { content: "答复内容 [1]。" } }],
								})}\n\n`,
							),
						);
						c.enqueue(encoder.encode("data: [DONE]\n\n"));
						c.close();
					},
				}),
				{ status: 200, headers: { "Content-Type": "text/event-stream" } },
			);
		};

		// A 创建文件夹作用域会话
		const folderRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					question: "文件夹作用域问题",
					scopeType: "folder",
					scopeNodeId: folderId,
				}),
			},
		);
		const folderParsed = parseSseFrames(await folderRes.text());
		const folderSessionId = String(
			(
				folderParsed.events.find((e) => e.event === "session")?.data.session as
					| { id?: string }
					| undefined
			)?.id ?? "",
		);

		// A 创建单文件作用域会话
		const fileRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					question: "单文件作用域问题",
					scopeType: "file",
					scopeNodeId: fileId,
				}),
			},
		);
		const fileParsed = parseSseFrames(await fileRes.text());
		const fileSessionId = String(
			(
				fileParsed.events.find((e) => e.event === "session")?.data.session as
					| { id?: string }
					| undefined
			)?.id ?? "",
		);

		const firstPage = await callRpc<{
			items: { id: string }[];
			nextOffset: number;
		}>("ai/listSessions", cookieA, { limit: 1 });
		expect(firstPage.body.nextOffset).toBe(1);
		const secondPage = await callRpc<{ items: { id: string }[] }>(
			"ai/listSessions",
			cookieA,
			{ limit: 1, offset: firstPage.body.nextOffset },
		);
		expect(secondPage.body.items).toHaveLength(1);
		expect(secondPage.body.items[0]?.id).not.toBe(firstPage.body.items[0]?.id);
		// 私有隔离：B 列表为空、无法读取或删除 A 的会话、也无法向 A 的会话追问
		const listB = await callRpc<{ items: unknown[] }>(
			"ai/listSessions",
			cookieB,
		);
		expect(listB.status).toBe(200);
		expect(listB.body.items).toHaveLength(0);

		const getB = await callRpc("ai/getSession", cookieB, {
			sessionId: folderSessionId,
		});
		expect(getB.status).toBe(404);

		const delB = await callRpc("ai/deleteSession", cookieB, {
			sessionId: folderSessionId,
		});
		expect(delB.status).toBe(404);

		const hijackRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieB },
				body: JSON.stringify({
					sessionId: folderSessionId,
					question: "越权追问",
				}),
			},
		);
		expect(hijackRes.status).toBe(404);

		// 1. 绑定文件夹移入回收站 -> 会话立即只读、禁止追问且不回退全空间
		await db
			.update(driveNodes)
			.set({ deletedAt: new Date() })
			.where(eq(driveNodes.id, folderId));

		const listAfterTrash = await callRpc<{
			items: Array<{
				id: string;
				readOnly: boolean;
				readOnlyReason: string | null;
			}>;
		}>("ai/listSessions", cookieA);
		const folderSummary = listAfterTrash.body.items.find(
			(s) => s.id === folderSessionId,
		);
		expect(folderSummary?.readOnly).toBe(true);
		expect(folderSummary?.readOnlyReason).toContain("回收站");

		const followUpTrash = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					sessionId: folderSessionId,
					question: "继续追问",
				}),
			},
		);
		expect(followUpTrash.status).toBe(409);

		// 对已进回收站节点新建会话也被拒绝
		const createOnTrash = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					question: "新建回收站会话",
					scopeType: "folder",
					scopeNodeId: folderId,
				}),
			},
		);
		expect(createOnTrash.status).toBe(410);

		// 2. 绑定文件永久清除 -> ON DELETE SET NULL 置空 scope_node_id，保留会话为只读历史
		await db.delete(driveNodes).where(eq(driveNodes.id, fileId));

		const detailAfterPurge = await callRpc<{
			session: {
				readOnly: boolean;
				scopeNodeId: string | null;
				scopeNodeName: string | null;
			};
			messages: unknown[];
		}>("ai/getSession", cookieA, { sessionId: fileSessionId });
		expect(detailAfterPurge.status).toBe(200);
		expect(detailAfterPurge.body.session.readOnly).toBe(true);
		expect(detailAfterPurge.body.session.scopeNodeId).toBeNull();
		expect(detailAfterPurge.body.session.scopeNodeName).toBe("guide.md");
		expect(detailAfterPurge.body.messages).toHaveLength(2);

		const followUpPurge = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					sessionId: fileSessionId,
					question: "继续追问已永久删除文件",
				}),
			},
		);
		expect(followUpPurge.status).toBe(409);

		// A 删除自己的会话成功
		const delA = await callRpc<{ deleted: boolean }>(
			"ai/deleteSession",
			cookieA,
			{ sessionId: folderSessionId },
		);
		expect(delA.status).toBe(200);
		expect(delA.body.deleted).toBe(true);
		const afterDel = await callRpc("ai/getSession", cookieA, {
			sessionId: folderSessionId,
		});
		expect(afterDel.status).toBe(404);
	});

	it("全空间会话、锁定作用域禁止篡改、AI 禁用拦截及上游错误持久化 error 状态", async () => {
		const { folderId } = await setupConfigAndFile();
		let failChat = false;

		activeFetch = async (input) => {
			if (String(input).endsWith("/embeddings")) {
				return new Response(
					JSON.stringify({
						model: "bge-m3",
						data: [{ index: 0, embedding: makeSparseVector({ 0: 1 }) }],
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			if (failChat) {
				return new Response(
					JSON.stringify({ error: { message: "upstream failure 500" } }),
					{ status: 500, headers: { "Content-Type": "application/json" } },
				);
			}
			const encoder = new TextEncoder();
			return new Response(
				new ReadableStream({
					start(c) {
						c.enqueue(
							encoder.encode(
								`data: ${JSON.stringify({
									model: "deepseek-chat",
									choices: [{ delta: { content: "全空间回答 [1]。" } }],
								})}\n\n`,
							),
						);
						c.enqueue(encoder.encode("data: [DONE]\n\n"));
						c.close();
					},
				}),
				{ status: 200, headers: { "Content-Type": "text/event-stream" } },
			);
		};

		// 1. 全空间默认会话
		const wsRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({ question: "全空间提问" }),
			},
		);
		expect(wsRes.status).toBe(200);
		const wsParsed = parseSseFrames(await wsRes.text());
		const wsSessionId = String(
			(
				wsParsed.events.find((e) => e.event === "session")?.data.session as
					| { id?: string }
					| undefined
			)?.id ?? "",
		);
		expect(wsSessionId).toBeTruthy();

		// 2. 尝试修改已有会话的检索作用域被拒绝
		const mutateScopeRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					sessionId: wsSessionId,
					question: "篡改作用域",
					scopeType: "folder",
					scopeNodeId: folderId,
				}),
			},
		);
		expect(mutateScopeRes.status).toBe(400);

		// 3. 上游错误流式输出 error 事件并落库 error 状态
		failChat = true;
		const errRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({
					sessionId: wsSessionId,
					question: "触发上游错误",
				}),
			},
		);
		expect(errRes.status).toBe(200);
		const errParsed = parseSseFrames(await errRes.text());
		expect(errParsed.events.some((e) => e.event === "error")).toBe(true);

		const detailAfterErr = await callRpc<{
			messages: Array<{ status: string; content: string }>;
		}>("ai/getSession", cookieA, { sessionId: wsSessionId });
		expect(detailAfterErr.body.messages.at(-1)?.status).toBe("error");

		// 4. 关闭 AI 后直接拒绝提问（400）
		const mod = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
		});
		await mod.updateConfig({
			enabled: false,
			chat: {
				baseUrl: "http://127.0.0.1:18080/v1",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:18080/v1",
				model: "bge-m3",
				dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timeoutMs: 30_000,
			},
			retrieval: { topK: 5, minSimilarity: 0.5, maxFileSizeMb: 20 },
		});
		const avail = await callRpc<{ enabled: boolean; configured: boolean }>(
			"ai/getChatAvailability",
			cookieA,
		);
		expect(avail.status).toBe(200);
		expect(avail.body.enabled).toBe(false);

		const disabledRes = await app.request(
			"http://localhost:3000/data/ai/chat/stream",
			{
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookieA },
				body: JSON.stringify({ question: "AI 关闭后提问" }),
			},
		);
		expect(disabledRes.status).toBe(400);
	});
});
