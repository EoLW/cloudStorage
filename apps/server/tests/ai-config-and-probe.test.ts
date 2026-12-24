import { randomUUID } from "node:crypto";

import {
	AI_CONFIG_SETTING_KEY,
	AI_ERROR_CODES,
	createAiModule,
	createOpenAiCompatibleClient,
	type FetchLike,
	isAiError,
	MASKED_API_KEY,
} from "@cloudstorage/api/ai";
import type { ApiUser, Context } from "@cloudstorage/api/context";
import { aiRouter } from "@cloudstorage/api/routers/ai";
import {
	appSettings,
	auditLogs,
	createDb,
	type Database,
	eq,
	user,
} from "@cloudstorage/db";
import { call, ORPCError } from "@orpc/server";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import { requireTestDatabaseUrl } from "../../../tests/setup/test-database-url";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
} from "./helpers/memory-ports";

const TEST_ENCRYPTION_KEY = "test-ai-config-encryption-key-32bytes!";

function jsonResponse(
	body: unknown,
	status = 200,
	headers?: Record<string, string>,
) {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"Content-Type": "application/json",
			...(headers ?? {}),
		},
	});
}

function makeApiUser(role: "founder" | "admin", id: string): ApiUser {
	const nowIso = "2026-12-16T00:00:00.000Z";
	return {
		id,
		name: role === "founder" ? "创始人测试" : "普通管理员测试",
		email: `${id}@example.com`,
		emailVerified: true,
		username: id,
		displayUsername: id,
		role,
		mustChangePassword: false,
		disabled: false,
		createdAt: nowIso,
		updatedAt: nowIso,
	};
}

describe("AI 模型客户端（原生 fetch 接缝）", () => {
	it("支持非流式对话调用并提取上游 Token 用量，支持本机/内网地址", async () => {
		const calls: Array<{ url: string; auth: string | null; body: unknown }> =
			[];
		const mockFetch: FetchLike = async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			calls.push({
				url,
				auth: headers.get("authorization"),
				body: init?.body ? JSON.parse(String(init.body)) : null,
			});
			return jsonResponse({
				model: "qwen2.5:14b",
				choices: [{ message: { content: "ok" } }],
				usage: {
					prompt_tokens: 12,
					completion_tokens: 4,
					total_tokens: 16,
				},
			});
		};

		const client = createOpenAiCompatibleClient({ fetch: mockFetch });
		const result = await client.chatCompletion({
			baseUrl: "http://127.0.0.1:11434/v1/",
			apiKey: "sk-local-test",
			model: "qwen2.5:14b",
			messages: [{ role: "user", content: "hi" }],
		});

		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
		expect(calls[0]?.auth).toBe("Bearer sk-local-test");
		expect(result.content).toBe("ok");
		expect(result.model).toBe("qwen2.5:14b");
		expect(result.usage).toEqual({
			promptTokens: 12,
			completionTokens: 4,
			totalTokens: 16,
		});
		expect(result.latencyMs).toBeGreaterThanOrEqual(0);
	});

	it("支持流式对话 SSE 切片并汇总最终 Token 用量", async () => {
		const sseBody = [
			'data: {"model":"deepseek-chat","choices":[{"delta":{"content":"你好"}}]}\n\n',
			'data: {"model":"deepseek-chat","choices":[{"delta":{"content":"，世界"}}]}\n\n',
			'data: {"model":"deepseek-chat","choices":[],"usage":{"prompt_tokens":20,"completion_tokens":8,"total_tokens":28}}\n\n',
			"data: [DONE]\n\n",
		].join("");

		const mockFetch: FetchLike = async () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(sseBody));
						controller.close();
					},
				}),
				{
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				},
			);

		const client = createOpenAiCompatibleClient({ fetch: mockFetch });
		const deltas: string[] = [];
		let doneEvent:
			| { model: string; usage?: { totalTokens: number } }
			| undefined;

		for await (const event of client.chatCompletionStream({
			baseUrl: "https://api.example.com/v1",
			apiKey: "sk-stream",
			model: "deepseek-chat",
			messages: [{ role: "user", content: "hello" }],
		})) {
			if (event.type === "delta") {
				deltas.push(event.text);
			} else {
				doneEvent = event;
			}
		}

		expect(deltas.join("")).toBe("你好，世界");
		expect(doneEvent?.model).toBe("deepseek-chat");
		expect(doneEvent?.usage?.totalTokens).toBe(28);
	});

	it("支持向量化调用、按 index 排序并准确返回 detectedDim", async () => {
		const vec0 = Array.from({ length: 1024 }, (_, i) => i * 0.001);
		const vec1 = Array.from({ length: 1024 }, (_, i) => i * 0.002);

		const mockFetch: FetchLike = async (input) => {
			expect(String(input)).toBe("http://192.168.1.50:8000/v1/embeddings");
			return jsonResponse({
				model: "bge-m3",
				data: [
					{ index: 1, embedding: vec1 },
					{ index: 0, embedding: vec0 },
				],
				usage: { prompt_tokens: 15, total_tokens: 15 },
			});
		};

		const client = createOpenAiCompatibleClient({ fetch: mockFetch });
		const result = await client.createEmbeddings({
			baseUrl: "http://192.168.1.50:8000/v1",
			apiKey: "",
			model: "bge-m3",
			input: ["第一段", "第二段"],
			dimensions: 1024,
		});

		expect(result.detectedDim).toBe(1024);
		expect(result.embeddings).toHaveLength(2);
		expect(result.embeddings[0]).toEqual(vec0);
		expect(result.embeddings[1]).toEqual(vec1);
		expect(result.usage).toEqual({
			promptTokens: 15,
			completionTokens: 0,
			totalTokens: 15,
		});
	});

	it("429 限流与 503 服务异常执行指数退避重试，401 不重试", async () => {
		const delays: number[] = [];
		let attempts = 0;

		const retryFetch: FetchLike = async () => {
			attempts += 1;
			if (attempts === 1) {
				return jsonResponse({ error: { message: "rate limited" } }, 429);
			}
			if (attempts === 2) {
				return jsonResponse({ error: { message: "service unavailable" } }, 503);
			}
			return jsonResponse({
				model: "gpt-4o-mini",
				choices: [{ message: { content: "recovered" } }],
			});
		};

		const client = createOpenAiCompatibleClient({
			fetch: retryFetch,
			sleep: async (ms) => {
				delays.push(ms);
			},
		});

		const result = await client.chatCompletion({
			baseUrl: "https://api.example.com/v1",
			apiKey: "sk-retry",
			model: "gpt-4o-mini",
			messages: [{ role: "user", content: "ping" }],
			maxRetries: 2,
		});

		expect(result.content).toBe("recovered");
		expect(attempts).toBe(3);
		expect(delays).toHaveLength(2);
		expect(delays[1]).toBeGreaterThan(delays[0] ?? 0);

		let authAttempts = 0;
		const authFailClient = createOpenAiCompatibleClient({
			fetch: async () => {
				authAttempts += 1;
				return jsonResponse({ error: { message: "invalid api key" } }, 401);
			},
			sleep: async () => undefined,
		});

		await expect(
			authFailClient.chatCompletion({
				baseUrl: "https://api.example.com/v1",
				apiKey: "sk-bad",
				model: "gpt-4o-mini",
				messages: [{ role: "user", content: "ping" }],
				maxRetries: 2,
			}),
		).rejects.toMatchObject({
			code: AI_ERROR_CODES.AI_UPSTREAM_ERROR,
			statusCode: 401,
		});
		expect(authAttempts).toBe(1);
	});

	it("429 重试尊重 Retry-After 并在耗尽重试后抛出 AI_UPSTREAM_RATE_LIMITED", async () => {
		const delays: number[] = [];
		const client = createOpenAiCompatibleClient({
			fetch: async () =>
				jsonResponse({ error: { message: "too many requests" } }, 429, {
					"retry-after": "1",
				}),
			sleep: async (ms) => {
				delays.push(ms);
			},
		});

		await expect(
			client.createEmbeddings({
				baseUrl: "https://api.example.com/v1",
				apiKey: "sk-limit",
				model: "bge-m3",
				input: "hello",
				maxRetries: 1,
			}),
		).rejects.toMatchObject({
			code: AI_ERROR_CODES.AI_UPSTREAM_RATE_LIMITED,
			statusCode: 429,
		});
		expect(delays).toEqual([1000]);
	});

	it("支持超时控制与 AbortSignal 中止", async () => {
		const hangingFetch: FetchLike = (_input, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => {
					reject(new DOMException("Aborted", "AbortError"));
				});
			});

		const client = createOpenAiCompatibleClient({ fetch: hangingFetch });

		await expect(
			client.chatCompletion({
				baseUrl: "http://127.0.0.1:9999/v1",
				apiKey: "sk-timeout",
				model: "test-model",
				messages: [{ role: "user", content: "ping" }],
				timeoutMs: 40,
				maxRetries: 0,
			}),
		).rejects.toSatisfy(
			(err: unknown) =>
				isAiError(err) && err.code === AI_ERROR_CODES.AI_UPSTREAM_TIMEOUT,
		);

		const abortController = new AbortController();
		setTimeout(() => abortController.abort(), 20);

		await expect(
			client.chatCompletion({
				baseUrl: "http://127.0.0.1:9999/v1",
				apiKey: "sk-abort",
				model: "test-model",
				messages: [{ role: "user", content: "ping" }],
				timeoutMs: 5_000,
				maxRetries: 0,
				signal: abortController.signal,
			}),
		).rejects.toSatisfy(
			(err: unknown) =>
				isAiError(err) && err.code === AI_ERROR_CODES.AI_ABORTED,
		);
	});

	it("向量化发送正 dimensions 命中 HTTP 400 时返回安全建议且不透传长错误或假密钥；未发送或非 400 保持原样", async () => {
		const fakeCanary = "sk-fake-embed-400-canary-9876543210";
		const longRawBody = `UPSTREAM_RAW_PREFIX ${fakeCanary} ${"x".repeat(360)} UPSTREAM_RAW_SUFFIX`;
		const capturedBodies: Array<Record<string, unknown>> = [];

		// 1. 实际发送正 dimensions + HTTP 400（长错误 + 假密钥）
		const dim400Client = createOpenAiCompatibleClient({
			fetch: async (_input, init) => {
				capturedBodies.push(
					JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
				);
				return jsonResponse({ error: { message: longRawBody } }, 400);
			},
			sleep: async () => undefined,
		});

		let caught: unknown;
		try {
			await dim400Client.createEmbeddings({
				baseUrl: "https://api.example.com/v1",
				apiKey: "sk-client-test",
				model: "BAAI/bge-m3",
				input: "hello",
				dimensions: 1024,
				maxRetries: 2,
			});
			expect.unreachable("应当抛出 AiError");
		} catch (error) {
			caught = error;
		}
		expect(capturedBodies).toHaveLength(1);
		expect(capturedBodies[0]?.dimensions).toBe(1024);
		expect(isAiError(caught)).toBe(true);
		if (isAiError(caught)) {
			expect(caught.code).toBe(AI_ERROR_CODES.AI_UPSTREAM_ERROR);
			expect(caught.statusCode).toBe(400);
			expect(caught.cause).toBeUndefined();
			expect(caught.message.length).toBeLessThanOrEqual(200);
			expect(caught.message).toContain("HTTP 400");
			expect(caught.message).toContain("请求体附带 dimensions 参数");
			expect(caught.message).not.toContain(fakeCanary);
			expect(caught.message).not.toContain("UPSTREAM_RAW_PREFIX");
			expect(caught.message).not.toContain("UPSTREAM_RAW_SUFFIX");
			expect(caught.message).not.toContain("sk-client-test");
		}

		// 2. 未发送有效正 dimensions（undefined / 0 / -1 / NaN / Infinity）+ HTTP 400：保持原错误语义
		for (const dim of [
			undefined,
			0,
			-1,
			Number.NaN,
			Number.POSITIVE_INFINITY,
		]) {
			const bodySeen: Array<Record<string, unknown>> = [];
			const noDimClient = createOpenAiCompatibleClient({
				fetch: async (_input, init) => {
					bodySeen.push(
						JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
					);
					return jsonResponse(
						{ error: { message: "bad input format without dimensions" } },
						400,
					);
				},
			});
			await expect(
				noDimClient.createEmbeddings({
					baseUrl: "https://api.example.com/v1",
					apiKey: "sk-client-test",
					model: "BAAI/bge-m3",
					input: "hello",
					dimensions: dim,
					maxRetries: 0,
				}),
			).rejects.toSatisfy((err: unknown) => {
				return (
					isAiError(err) &&
					err.code === AI_ERROR_CODES.AI_UPSTREAM_ERROR &&
					err.statusCode === 400 &&
					err.message.includes("bad input format without dimensions") &&
					!err.message.includes("请求体附带 dimensions 参数")
				);
			});
			expect("dimensions" in (bodySeen[0] ?? {})).toBe(false);
		}

		// 3. 发送正 dimensions 但返回非 400（401 / 422 / 500）：不改写为关闭 dimensions 建议
		for (const status of [401, 422, 500]) {
			const detail = `upstream non-400 status=${status}`;
			const non400Client = createOpenAiCompatibleClient({
				fetch: async () => jsonResponse({ error: { message: detail } }, status),
				sleep: async () => undefined,
			});
			await expect(
				non400Client.createEmbeddings({
					baseUrl: "https://api.example.com/v1",
					apiKey: "sk-client-test",
					model: "BAAI/bge-m3",
					input: "hello",
					dimensions: 1024,
					maxRetries: 0,
				}),
			).rejects.toSatisfy((err: unknown) => {
				return (
					isAiError(err) &&
					err.code === AI_ERROR_CODES.AI_UPSTREAM_ERROR &&
					err.statusCode === status &&
					err.message.includes(detail) &&
					!err.message.includes("请求体附带 dimensions 参数")
				);
			});
		}
	});
});

describe("AI 全局配置、加密存储、探活与创始人权限边界（真实 PostgreSQL）", () => {
	let db: Database;
	let originalAiSetting: unknown | undefined;
	let founderId: string;
	let adminId: string;
	const createdAuditRequestIds: string[] = [];

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: requireTestDatabaseUrl() });
		const existing = await db
			.select()
			.from(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY))
			.limit(1);
		originalAiSetting = existing[0]?.value;

		founderId = `usr_ai_founder_${randomUUID().slice(0, 8)}`;
		adminId = `usr_ai_admin_${randomUUID().slice(0, 8)}`;
		const now = new Date();
		await db.insert(user).values([
			{
				id: founderId,
				name: "AI 创始人测试",
				email: `${founderId}@example.com`,
				emailVerified: true,
				username: founderId,
				displayUsername: founderId,
				role: "founder",
				mustChangePassword: false,
				disabled: false,
				createdAt: now,
				updatedAt: now,
			},
			{
				id: adminId,
				name: "AI 普通管理员测试",
				email: `${adminId}@example.com`,
				emailVerified: true,
				username: adminId,
				displayUsername: adminId,
				role: "admin",
				mustChangePassword: false,
				disabled: false,
				createdAt: now,
				updatedAt: now,
			},
		]);
	});

	beforeEach(async () => {
		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
	});

	afterEach(async () => {
		for (const reqId of createdAuditRequestIds.splice(0)) {
			await db.delete(auditLogs).where(eq(auditLogs.requestId, reqId));
		}
	});

	afterAll(async () => {
		if (!db) return;
		try {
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
			await db.delete(user).where(eq(user.id, founderId));
			await db.delete(user).where(eq(user.id, adminId));
		} finally {
			await db.$client.end();
		}
	});

	function createRouterContext(
		role: "founder" | "admin" | null,
		aiFetch?: FetchLike,
	): { context: Context; requestId: string } {
		const requestId = `req_ai_${randomUUID().slice(0, 8)}`;
		createdAuditRequestIds.push(requestId);
		const apiUser =
			role === "founder"
				? makeApiUser("founder", founderId)
				: role === "admin"
					? makeApiUser("admin", adminId)
					: null;
		const storage = createMemoryStorageService();
		const queue = createMemoryQueuePort();

		const context: Context = {
			db,
			auth: {} as never,
			session: apiUser
				? ({
						user: {
							id: apiUser.id,
							email: apiUser.email,
							name: apiUser.name,
						},
						session: { id: `sess_${apiUser.id}`, userId: apiUser.id },
					} as never)
				: null,
			user: apiUser,
			requestHeaders: new Headers(),
			requestSecure: false,
			setCookie: () => undefined,
			ip: "127.0.0.1",
			requestId,
			env: {
				BETTER_AUTH_SECRET: "test-secret",
				STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
				NODE_ENV: "test",
			},
			storage,
			queue,
			mailer: {
				send: async () => undefined,
				verify: async () => ({ ok: true, message: "ok" }),
			},
			redis: null,
			now: () => new Date("2026-12-16T08:00:00.000Z"),
			aiFetch,
		};

		return { context, requestId };
	}

	it("加密持久化 ai.config、脱敏读取、留空保留旧密文并检测向量模型变更", async () => {
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			now: () => new Date("2026-12-16T08:00:00.000Z"),
		});

		const initial = await ai.getConfig();
		expect(initial.enabled).toBe(false);
		expect(initial.configured).toBe(false);
		expect(initial.chat.apiKeyConfigured).toBe(false);
		expect(initial.chat.apiKeyMasked).toBeNull();

		const saved = await ai.updateConfig({
			enabled: true,
			chat: {
				baseUrl: "https://api.deepseek.com/v1/",
				apiKey: "sk-chat-secret-123456",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "sk-embed-secret-654321",
				model: "bge-m3",
				dimensions: 1024,
				timeoutMs: 20_000,
			},
			retrieval: {
				topK: 8,
				minSimilarity: 0.3,
				maxFileSizeMb: 20,
			},
		});

		expect(saved.config.enabled).toBe(true);
		expect(saved.config.configured).toBe(true);
		expect(saved.config.chat.baseUrl).toBe("https://api.deepseek.com/v1");
		expect(saved.config.chat.apiKeyConfigured).toBe(true);
		expect(saved.config.chat.apiKeyMasked).toBe(MASKED_API_KEY);
		expect(saved.config.embedding.apiKeyConfigured).toBe(true);
		expect(saved.config.embedding.apiKeyMasked).toBe(MASKED_API_KEY);
		expect(saved.embeddingModelChanged).toBe(false);

		// 验证数据库密文落盘，不包含明文密钥
		const rawRows = await db
			.select()
			.from(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY))
			.limit(1);
		const rawJson = JSON.stringify(rawRows[0]?.value);
		expect(rawJson).not.toContain("sk-chat-secret-123456");
		expect(rawJson).not.toContain("sk-embed-secret-654321");

		// 验证解密后与原始密钥一致
		const resolved = await ai.getResolvedConfig();
		expect(resolved.chat.apiKey).toBe("sk-chat-secret-123456");
		expect(resolved.embedding.apiKey).toBe("sk-embed-secret-654321");

		// 留空密钥更新其他参数，保留旧密文；更换向量模型返回 embeddingModelChanged: true
		const updated = await ai.updateConfig({
			enabled: true,
			chat: {
				baseUrl: "https://api.deepseek.com/v1",
				apiKey: "",
				model: "deepseek-reasoner",
				timeoutMs: 45_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:11434/v1",
				model: "text-embedding-v3",
				dimensions: 1024,
				timeoutMs: 25_000,
			},
			retrieval: {
				topK: 6,
				minSimilarity: 0.35,
				maxFileSizeMb: 15,
			},
		});

		expect(updated.embeddingModelChanged).toBe(true);
		expect(updated.embeddingDimensionsChanged).toBe(false);
		expect(updated.needsRebuild).toBe(true);
		expect(updated.config.chat.apiKeyConfigured).toBe(true);
		expect(updated.config.embedding.apiKeyConfigured).toBe(true);

		const resolvedAfter = await ai.getResolvedConfig();
		expect(resolvedAfter.chat.apiKey).toBe("sk-chat-secret-123456");
		expect(resolvedAfter.embedding.apiKey).toBe("sk-embed-secret-654321");
		expect(resolvedAfter.chat.model).toBe("deepseek-reasoner");
	});

	it("创始人仅填写向量化模型可启用检索，问答仍不可用且不会创建会话", async () => {
		const { context } = createRouterContext("founder");
		const saved = await call(
			aiRouter.updateConfig,
			{
				enabled: true,
				chat: { baseUrl: "", model: "", timeoutMs: 30_000 },
				embedding: {
					baseUrl: "http://127.0.0.1:11434/v1",
					model: "bge-m3",
					dimensions: 1024,
					timeoutMs: 30_000,
				},
				retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
			},
			{ context },
		);
		expect(saved.config.enabled).toBe(true);
		expect(
			await call(aiRouter.getChatAvailability, undefined, { context }),
		).toEqual({
			enabled: true,
			configured: false,
		});
		const ai = createAiModule({ db, encryptionKey: TEST_ENCRYPTION_KEY });
		await expect(
			ai.streamChat({ userId: founderId, question: "如何使用？" }),
		).rejects.toMatchObject({
			code: AI_ERROR_CODES.AI_NOT_CONFIGURED,
			message: expect.stringContaining("对话模型"),
		});
		expect(await ai.listChatSessions({ userId: founderId })).toEqual([]);
	});

	it("启用 AI 时缺少向量化模型参数或接口协议非法将被拒绝", async () => {
		const founder = createRouterContext("founder");

		await expect(
			call(
				aiRouter.updateConfig,
				{
					enabled: true,
					chat: {
						baseUrl: "",
						model: "",
						timeoutMs: 30_000,
					},
					embedding: {
						baseUrl: "http://127.0.0.1:11434/v1",
						model: "",
						dimensions: 1024,
						timeoutMs: 30_000,
					},
					retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
				},
				{ context: founder.context },
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });

		await expect(
			call(
				aiRouter.updateConfig,
				{
					enabled: false,
					chat: {
						baseUrl: "ftp://invalid.local/v1",
						model: "test",
						timeoutMs: 30_000,
					},
					embedding: {
						baseUrl: "",
						model: "",
						dimensions: 1024,
						timeoutMs: 30_000,
					},
					retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
				},
				{ context: founder.context },
			),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});

	it("探活支持未保存表单参数覆盖、留空密钥回退已存密文，并返回延迟与 detectedDim", async () => {
		const seenAuths: string[] = [];
		const mockFetch: FetchLike = async (input, init) => {
			const headers = new Headers(init?.headers);
			seenAuths.push(headers.get("authorization") ?? "");
			const url = String(input);
			if (url.endsWith("/chat/completions")) {
				return jsonResponse({
					model: "unsaved-chat-model",
					choices: [{ message: { content: "ok" } }],
					usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
				});
			}
			if (url.endsWith("/embeddings")) {
				return jsonResponse({
					model: "unsaved-embed-model",
					data: [{ index: 0, embedding: Array(1024).fill(0.1) }],
					usage: { prompt_tokens: 3, total_tokens: 3 },
				});
			}
			return jsonResponse({ error: { message: "not found" } }, 404);
		};

		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			fetch: mockFetch,
		});

		// 先保存一份基础配置
		await ai.updateConfig({
			enabled: false,
			chat: {
				baseUrl: "http://127.0.0.1:8080/v1",
				apiKey: "sk-saved-chat",
				model: "saved-chat",
				timeoutMs: 10_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:8081/v1",
				apiKey: "sk-saved-embed",
				model: "saved-embed",
				dimensions: 1024,
				timeoutMs: 10_000,
			},
			retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
		});

		// 1. 覆盖未保存的新地址与新密钥探活对话模型
		const chatProbe = await ai.probeConnection({
			target: "chat",
			override: {
				baseUrl: "http://localhost:11434/v1",
				apiKey: "sk-unsaved-override",
				model: "unsaved-chat-model",
				timeoutMs: 5_000,
			},
		});
		expect(chatProbe.ok).toBe(true);
		expect(chatProbe.model).toBe("unsaved-chat-model");
		expect(chatProbe.latencyMs).toBeGreaterThanOrEqual(0);
		expect(chatProbe.usage?.totalTokens).toBe(7);
		expect(seenAuths[0]).toBe("Bearer sk-unsaved-override");

		// 2. 留空密钥覆盖模型地址探活向量模型，回退已保存密钥并返回 detectedDim
		const embedProbe = await ai.probeConnection({
			target: "embedding",
			override: {
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "",
				model: "unsaved-embed-model",
				dimensions: 1024,
			},
		});
		expect(embedProbe.ok).toBe(true);
		expect(embedProbe.detectedDim).toBe(1024);
		expect(embedProbe.latencyMs).toBeGreaterThanOrEqual(0);
		expect(seenAuths[1]).toBe("Bearer sk-saved-embed");
	});

	it("探活在超时或上游返回错误时返回 ok=false 与清晰错误说明", async () => {
		const errorAi = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			fetch: async () =>
				jsonResponse({ error: { message: "invalid_api_key" } }, 401),
		});

		const authErr = await errorAi.probeConnection({
			target: "embedding",
			override: {
				baseUrl: "https://api.example.com/v1",
				apiKey: "sk-wrong",
				model: "text-embedding-3-small",
				dimensions: 1024,
			},
		});
		expect(authErr.ok).toBe(false);
		expect(authErr.statusCode).toBe(401);
		expect(authErr.message).toContain("invalid_api_key");

		const timeoutAi = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			fetch: (_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("Aborted", "AbortError"));
					});
				}),
		});

		const timeoutErr = await timeoutAi.probeConnection({
			target: "chat",
			override: {
				baseUrl: "http://127.0.0.1:19999/v1",
				apiKey: "sk-test",
				model: "slow-model",
				timeoutMs: 30,
			},
		});
		expect(timeoutErr.ok).toBe(false);
		expect(timeoutErr.message).toContain("超时");
	});

	it("控制面路由严格限定创始人管理员访问（普通管理员 403，未登录 401），更新写入脱敏审计日志", async () => {
		const validInput = {
			enabled: true,
			chat: {
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "sk-super-secret-chat-key",
				model: "qwen2.5:14b",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "sk-super-secret-embed-key",
				model: "bge-m3",
				dimensions: 1024,
				timeoutMs: 30_000,
			},
			retrieval: {
				topK: 8,
				minSimilarity: 0.25,
				maxFileSizeMb: 20,
			},
		};

		// 未登录返回 401 UNAUTHORIZED
		const anon = createRouterContext(null);
		await expect(
			call(aiRouter.getConfig, undefined, { context: anon.context }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });

		// 普通管理员调用三个入口全部返回 403 FORBIDDEN
		const normalAdmin = createRouterContext("admin");
		for (const fn of [
			() =>
				call(aiRouter.getConfig, undefined, { context: normalAdmin.context }),
			() =>
				call(aiRouter.updateConfig, validInput, {
					context: normalAdmin.context,
				}),
			() =>
				call(
					aiRouter.probeConnection,
					{ target: "chat" },
					{ context: normalAdmin.context },
				),
		]) {
			try {
				await fn();
				expect.unreachable("普通管理员应当被拒绝");
			} catch (error) {
				expect(error).toBeInstanceOf(ORPCError);
				expect((error as ORPCError<string, unknown>).code).toBe("FORBIDDEN");
				expect((error as ORPCError<string, unknown>).status).toBe(403);
			}
		}

		// 创始人管理员更新配置并验证审计日志脱敏
		const mockFetch: FetchLike = async () =>
			jsonResponse({
				model: "bge-m3",
				data: [{ index: 0, embedding: Array(1024).fill(0.25) }],
			});
		const founder = createRouterContext("founder", mockFetch);

		const updateRes = await call(aiRouter.updateConfig, validInput, {
			context: founder.context,
		});
		expect(updateRes.config.enabled).toBe(true);
		expect(updateRes.config.chat.apiKeyMasked).toBe(MASKED_API_KEY);

		const auditRows = await db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.requestId, founder.requestId));
		expect(auditRows).toHaveLength(1);
		expect(auditRows[0]?.action).toBe("ai.config.update");
		expect(auditRows[0]?.resourceId).toBe("ai.config");
		const auditMetadataJson = JSON.stringify(auditRows[0]?.metadata);
		expect(auditMetadataJson).not.toContain("sk-super-secret-chat-key");
		expect(auditMetadataJson).not.toContain("sk-super-secret-embed-key");
		expect(auditMetadataJson).toContain("[已隐藏]");

		// 创始人调用探活
		const probeRes = await call(
			aiRouter.probeConnection,
			{ target: "embedding" },
			{ context: founder.context },
		);
		expect(probeRes.ok).toBe(true);
		expect(probeRes.detectedDim).toBe(1024);
	});

	it("配置更新拦截与数据库向量列维度（1024）不一致的提交并给出明确提示", async () => {
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
		});

		await expect(
			ai.updateConfig({
				enabled: true,
				chat: {
					baseUrl: "https://api.deepseek.com/v1",
					apiKey: "sk-chat",
					model: "deepseek-chat",
					timeoutMs: 30_000,
				},
				embedding: {
					baseUrl: "http://127.0.0.1:11434/v1",
					apiKey: "sk-embed",
					model: "bge-m3",
					dimensions: 1536,
					timeoutMs: 30_000,
				},
				retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
			}),
		).rejects.toSatisfy(
			(err: unknown) =>
				isAiError(err) &&
				err.code === AI_ERROR_CODES.AI_DIMENSION_MISMATCH &&
				err.message.includes("1024"),
		);

		const founder = createRouterContext("founder");
		await expect(
			call(
				aiRouter.updateConfig,
				{
					enabled: false,
					chat: {
						baseUrl: "",
						model: "",
						timeoutMs: 30_000,
					},
					embedding: {
						baseUrl: "",
						model: "",
						dimensions: 768,
						timeoutMs: 30_000,
					},
					retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
				},
				{ context: founder.context },
			),
		).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof ORPCError &&
				err.code === "BAD_REQUEST" &&
				err.message.includes("1024"),
		);
	});

	it("embedding.sendDimensions 开关默认开启，关闭后探活与保存均兼容不接受 dimensions 参数的模型（如 BAAI/bge-m3）", async () => {
		const capturedBodies: Array<Record<string, unknown>> = [];
		const mockFetch: FetchLike = async (_input, init) => {
			const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<
				string,
				unknown
			>;
			capturedBodies.push(parsed);
			return jsonResponse({
				model: "BAAI/bge-m3",
				data: [{ index: 0, embedding: Array(1024).fill(0.1) }],
			});
		};

		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			fetch: mockFetch,
		});

		// 默认值应为 true
		const initial = await ai.getConfig();
		expect(initial.embedding.sendDimensions).toBe(true);

		// 保存为 false
		const saved = await ai.updateConfig({
			enabled: true,
			chat: {
				baseUrl: "https://api.example.com/v1",
				apiKey: "sk-chat",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "https://api.example.com/v1",
				apiKey: "sk-embed",
				model: "BAAI/bge-m3",
				dimensions: 1024,
				sendDimensions: false,
				timeoutMs: 30_000,
			},
			retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
		});
		expect(saved.config.embedding.sendDimensions).toBe(false);

		// 未传 sendDimensions 更新其他项时保留既有 false
		const updatedWithoutFlag = await ai.updateConfig({
			enabled: true,
			chat: {
				baseUrl: "https://api.example.com/v1",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "https://api.example.com/v1",
				model: "BAAI/bge-m3",
				dimensions: 1024,
				timeoutMs: 20_000,
			},
			retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
		});
		expect(updatedWithoutFlag.config.embedding.sendDimensions).toBe(false);

		// 使用已保存配置探活：请求体不含 dimensions
		const probeSaved = await ai.probeConnection({ target: "embedding" });
		expect(probeSaved.ok).toBe(true);
		expect(probeSaved.detectedDim).toBe(1024);
		expect("dimensions" in (capturedBodies[0] ?? {})).toBe(false);

		// 探活通过 override 显式开启 sendDimensions: true：请求体附带 dimensions=1024
		const probeOverrideOn = await ai.probeConnection({
			target: "embedding",
			override: { sendDimensions: true },
		});
		expect(probeOverrideOn.ok).toBe(true);
		expect(capturedBodies[1]?.dimensions).toBe(1024);
	});

	it("真实探活 handler 在向量化 HTTP 400 下按 sendDimensions 两态与非 400 返回安全提示且不透传假密钥", async () => {
		const fakeCanary = "sk-fake-probe-400-canary-1234567890";
		const longRawBody = `PROBE_RAW_START ${fakeCanary} ${"y".repeat(360)} PROBE_RAW_END`;
		const capturedBodies: Array<Record<string, unknown>> = [];
		let nextStatus = 400;
		let nextMessage = longRawBody;

		const mockFetch: FetchLike = async (_input, init) => {
			capturedBodies.push(
				JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
			);
			return jsonResponse({ error: { message: nextMessage } }, nextStatus);
		};

		const founder = createRouterContext("founder", mockFetch);
		await call(
			aiRouter.updateConfig,
			{
				enabled: true,
				chat: {
					baseUrl: "https://api.example.com/v1",
					apiKey: "sk-chat-probe",
					model: "deepseek-chat",
					timeoutMs: 30_000,
				},
				embedding: {
					baseUrl: "https://api.example.com/v1",
					apiKey: "sk-embed-probe",
					model: "BAAI/bge-m3",
					dimensions: 1024,
					sendDimensions: true,
					timeoutMs: 30_000,
				},
				retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
			},
			{ context: founder.context },
		);

		// 1. sendDimensions=true 且 HTTP 400（长错误 + 假密钥）
		const probeOn400 = await call(
			aiRouter.probeConnection,
			{ target: "embedding" },
			{ context: founder.context },
		);
		expect(probeOn400.ok).toBe(false);
		expect(probeOn400.target).toBe("embedding");
		expect(probeOn400.statusCode).toBe(400);
		expect(probeOn400.message.length).toBeLessThanOrEqual(200);
		expect(probeOn400.message).toContain("HTTP 400");
		expect(probeOn400.message).toContain("请求体附带 dimensions 参数");
		expect(probeOn400.message).not.toContain(fakeCanary);
		expect(probeOn400.message).not.toContain("PROBE_RAW_START");
		expect(probeOn400.message).not.toContain("PROBE_RAW_END");
		expect(capturedBodies[0]?.dimensions).toBe(1024);

		// 2. sendDimensions=false 且 HTTP 400：不附带 dimensions，也不提示关闭 dimensions
		nextMessage = "model does not accept empty input";
		const probeOff400 = await call(
			aiRouter.probeConnection,
			{ target: "embedding", override: { sendDimensions: false } },
			{ context: founder.context },
		);
		expect(probeOff400.ok).toBe(false);
		expect(probeOff400.target).toBe("embedding");
		expect(probeOff400.statusCode).toBe(400);
		expect(probeOff400.message).toContain("model does not accept empty input");
		expect(probeOff400.message).not.toContain("请求体附带 dimensions 参数");
		expect("dimensions" in (capturedBodies[1] ?? {})).toBe(false);

		// 3. sendDimensions=true 且非 400（HTTP 422）：不提示关闭 dimensions
		nextStatus = 422;
		nextMessage = "unprocessable embedding request";
		const probeOn422 = await call(
			aiRouter.probeConnection,
			{ target: "embedding", override: { sendDimensions: true } },
			{ context: founder.context },
		);
		expect(probeOn422.ok).toBe(false);
		expect(probeOn422.target).toBe("embedding");
		expect(probeOn422.statusCode).toBe(422);
		expect(probeOn422.message).toContain("unprocessable embedding request");
		expect(probeOn422.message).not.toContain("请求体附带 dimensions 参数");
		expect(capturedBodies[2]?.dimensions).toBe(1024);
	});
});
