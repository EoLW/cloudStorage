import {
	AI_CONFIG_SETTING_KEY,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	AI_ERROR_CODES,
	type AiChatSseEvent,
	type AiConfigStored,
	AiError,
	type AiErrorCode,
	createAiModule,
	createOpenAiCompatibleClient,
	type FetchLike,
	isAiError,
} from "@cloudstorage/api/ai";
import type { QueuePort } from "@cloudstorage/api/context";
import {
	aiChatMessages,
	aiChatSessions,
	aiDocumentChunks,
	aiDocumentIndexes,
	appSettings,
	type Database,
	driveNodes,
} from "@cloudstorage/db";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
	AI_CHAT_SSE_GENERIC_ERROR_MESSAGE,
	pumpAiChatSseEvents,
} from "../src/data-plane";

const TEST_ENCRYPTION_KEY = "property-test-ai-encryption-key-32bytes!";
const TRAILING_ELLIPSIS_RE = /(\.{3}|…)\s*$/;

function createStoredAiConfig(): AiConfigStored {
	return {
		enabled: true,
		chat: {
			baseUrl: "https://mock-ai.local/v1",
			apiKeyEncrypted: null,
			model: "mock-chat-model",
			timeoutMs: 10_000,
		},
		embedding: {
			baseUrl: "https://mock-ai.local/v1",
			apiKeyEncrypted: null,
			model: "mock-embed-model",
			dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
			timeoutMs: 10_000,
		},
		retrieval: {
			topK: 5,
			minSimilarity: 0.2,
			maxFileSizeMb: 20,
		},
		updatedAt: "2026-12-16T00:00:00.000Z",
	};
}

function makeQueryBuilder<T>(rows: T[]) {
	const promise = Promise.resolve(rows);
	const builder = Object.assign(promise, {
		innerJoin: () => builder,
		leftJoin: () => builder,
		where: () => builder,
		returning: () => builder,
		orderBy: () => builder,
		limit: () => builder,
	});
	return builder;
}

function createIndexerStubDb(options: {
	nodeRows: Array<{
		id: string;
		name: string;
		type: "file" | "folder";
		extension: string | null;
		mimeType: string | null;
		deletedAt?: Date | null;
		status?: string | null;
		embeddingModel?: string | null;
		embeddingDimensions?: number | null;
		chunkCount?: number | null;
	}>;
}): Database {
	const configRow = {
		key: AI_CONFIG_SETTING_KEY,
		value: createStoredAiConfig(),
	};

	const db = {
		select: () => ({
			from: (table: unknown) => {
				if (table === appSettings) return makeQueryBuilder([configRow]);
				if (table === aiDocumentIndexes) return makeQueryBuilder([]);
				if (table === driveNodes) return makeQueryBuilder(options.nodeRows);
				return makeQueryBuilder([]);
			},
		}),
		insert: () => ({
			values: () => ({
				onConflictDoUpdate: async () => [],
				returning: async () => [],
			}),
		}),
		update: () => ({
			set: () => ({
				where: () => makeQueryBuilder([]),
			}),
		}),
	};

	return db as unknown as Database;
}

function createChatStubDb(options: {
	hasHistory: boolean;
	hasRetrievalHits: boolean;
	sessionId?: string;
}): Database {
	const now = new Date("2026-12-16T10:00:00.000Z");
	const sessionId = options.sessionId ?? "sess_prop_1";
	const configRow = {
		key: AI_CONFIG_SETTING_KEY,
		value: createStoredAiConfig(),
	};
	const existingSession = {
		id: sessionId,
		userId: "user_prop_1",
		title: "历史会话",
		scopeType: "workspace" as const,
		scopeNodeId: null,
		scopeNodeName: null,
		createdAt: now,
		updatedAt: now,
	};
	const historyRows = options.hasHistory
		? [
				{
					id: "msg_prev_u",
					sessionId,
					role: "user" as const,
					status: "completed" as const,
					content: "上一轮问题",
					citations: [],
					model: null,
					usage: null,
					createdAt: new Date("2026-12-16T09:59:00.000Z"),
				},
				{
					id: "msg_prev_a",
					sessionId,
					role: "assistant" as const,
					status: "completed" as const,
					content: "上一轮回答",
					citations: [],
					model: "mock-chat-model",
					usage: null,
					createdAt: new Date("2026-12-16T09:59:10.000Z"),
				},
			]
		: [];

	const retrievalChunkRows = options.hasRetrievalHits
		? [
				{
					id: "chunk_prop_1",
					chunkId: "chunk_prop_1",
					nodeId: "node_prop_1",
					nodeName: "设计文档.md",
					mimeType: "text/markdown",
					extension: "md",
					size: 1024,
					chunkIndex: 0,
					content: "这是命中的知识库文档内容片段。",
					locator: {
						kind: "markdown",
						headingPath: ["概览"],
						lineStart: 1,
						lineEnd: 5,
						excerpt: "这是命中的知识库文档内容片段。",
					},
					score: 0.91,
				},
			]
		: [];

	const db = {
		select: () => ({
			from: (table: unknown) => {
				if (table === appSettings) return makeQueryBuilder([configRow]);
				if (table === aiChatSessions) {
					return makeQueryBuilder(options.hasHistory ? [existingSession] : []);
				}
				if (table === aiChatMessages) return makeQueryBuilder(historyRows);
				if (table === aiDocumentChunks) {
					return makeQueryBuilder(retrievalChunkRows);
				}
				return makeQueryBuilder([]);
			},
		}),
		insert: (table: unknown) => ({
			values: (values: Record<string, unknown>) => ({
				returning: async () => {
					if (table === aiChatSessions) {
						return [
							{
								id: (values.id as string) ?? sessionId,
								userId: values.userId as string,
								title: values.title as string,
								scopeType: values.scopeType as "workspace" | "folder" | "file",
								scopeNodeId: (values.scopeNodeId as string | null) ?? null,
								scopeNodeName: (values.scopeNodeName as string | null) ?? null,
								createdAt: (values.createdAt as Date) ?? now,
								updatedAt: (values.updatedAt as Date) ?? now,
							},
						];
					}
					return [];
				},
			}),
		}),
		transaction: async <T>(
			callback: (tx: {
				insert: () => { values: () => Promise<void> };
				update: () => {
					set: () => { where: () => Promise<void> };
				};
			}) => Promise<T>,
		) =>
			callback({
				insert: () => ({
					values: async () => undefined,
				}),
				update: () => ({
					set: () => ({
						where: async () => undefined,
					}),
				}),
			}),
	};

	return db as unknown as Database;
}

function makeEmbeddingResponse(): Response {
	const embedding = Array.from(
		{ length: AI_EMBEDDING_COLUMN_DIMENSIONS },
		(_, idx) => (idx === 0 ? 1 : 0),
	);
	return new Response(
		JSON.stringify({
			model: "mock-embed-model",
			data: [{ index: 0, embedding }],
		}),
		{
			status: 200,
			headers: { "Content-Type": "application/json" },
		},
	);
}

function makeChatCompletionResponse(content: string): Response {
	return new Response(
		JSON.stringify({
			model: "mock-chat-model",
			choices: [{ message: { content } }],
		}),
		{
			status: 200,
			headers: { "Content-Type": "application/json" },
		},
	);
}

function makeChatSseResponse(chunks: readonly string[]): Response {
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(
					encoder.encode(
						`data: ${JSON.stringify({
							model: "mock-chat-model",
							choices: [{ delta: { content: chunk } }],
						})}\n\n`,
					),
				);
			}
			controller.enqueue(encoder.encode("data: [DONE]\n\n"));
			controller.close();
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

function parseSseFrames(chunks: readonly Uint8Array[]): Array<{
	event: string;
	data: Record<string, unknown>;
}> {
	const raw = chunks.map((c) => new TextDecoder().decode(c)).join("");
	const parsed: Array<{ event: string; data: Record<string, unknown> }> = [];
	for (const block of raw.split("\n\n")) {
		const trimmed = block.trim();
		if (!trimmed || trimmed.startsWith(":")) continue;
		let event = "";
		const dataLines: string[] = [];
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("event:")) {
				event = line.slice("event:".length).trim();
			} else if (line.startsWith("data:")) {
				dataLines.push(line.slice("data:".length).trim());
			}
		}
		if (event && dataLines.length > 0) {
			parsed.push({
				event,
				data: JSON.parse(dataLines.join("\n")) as Record<string, unknown>,
			});
		}
	}
	return parsed;
}

describe("Phase 1 AI RAG 后端缺陷回归属性测试", () => {
	it("缺陷 1：流式 AbortSignal 在收到响应头后不提前解绑，任意中止点立即退出并取消上游 reader", async () => {
		const chunksArb = fc.array(
			fc
				.string({ minLength: 1, maxLength: 24 })
				.filter((s) => s.trim().length > 0),
			{ minLength: 2, maxLength: 10 },
		);

		await fc.assert(
			fc.asyncProperty(chunksArb, fc.nat(), async (chunks, rawAbortIdx) => {
				const abortIndex = rawAbortIdx % chunks.length;
				const encoder = new TextEncoder();
				const frames = [
					...chunks.map(
						(text) =>
							`data: ${JSON.stringify({
								model: "mock-stream-model",
								choices: [{ delta: { content: text } }],
							})}\n\n`,
					),
					"data: [DONE]\n\n",
				];

				let pulledCount = 0;
				let cancelled = false;
				let capturedFetchSignal: AbortSignal | undefined;

				const mockFetch: FetchLike = async (_url, init) => {
					capturedFetchSignal = init?.signal ?? undefined;
					const body = new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								if (pulledCount >= frames.length) {
									controller.close();
									return;
								}
								const frame = frames[pulledCount];
								pulledCount += 1;
								if (frame !== undefined) {
									controller.enqueue(encoder.encode(frame));
								}
							},
							cancel() {
								cancelled = true;
							},
						},
						{ highWaterMark: 0 },
					);
					return new Response(body, {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					});
				};

				const client = createOpenAiCompatibleClient({ fetch: mockFetch });
				const controller = new AbortController();
				const received: string[] = [];
				let caughtError: unknown;

				try {
					for await (const event of client.chatCompletionStream({
						baseUrl: "https://mock-ai.local/v1",
						apiKey: "test-key",
						model: "mock-stream-model",
						messages: [{ role: "user", content: "测试中止" }],
						timeoutMs: 10_000,
						maxRetries: 0,
						signal: controller.signal,
					})) {
						if (event.type === "delta") {
							received.push(event.text);
							if (received.length === abortIndex + 1) {
								controller.abort();
							}
						}
					}
				} catch (error) {
					caughtError = error;
				}

				expect(isAiError(caughtError)).toBe(true);
				if (isAiError(caughtError)) {
					expect(caughtError.code).toBe(AI_ERROR_CODES.AI_ABORTED);
				}
				expect(cancelled).toBe(true);
				expect(capturedFetchSignal?.aborted).toBe(true);
				expect(received).toEqual(chunks.slice(0, abortIndex + 1));
				expect(pulledCount).toBe(abortIndex + 1);
			}),
			{ numRuns: 100 },
		);
	});

	it("缺陷 6：rebuildWorkspace 与 triggerNodeIndex 严格反映队列实际成功入队计数，绝不在队列失败时谎报成功", async () => {
		const extArb = fc.constantFrom("md", "txt", "pdf", "docx");
		const filePlanArb = fc.array(
			fc.record({
				ext: extArb,
				succeeds: fc.boolean(),
			}),
			{ minLength: 0, maxLength: 15 },
		);

		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await fc.assert(
				fc.asyncProperty(filePlanArb, fc.boolean(), async (filePlan, force) => {
					const nodeRows = filePlan.map((item, idx) => ({
						id: `node_${idx}`,
						name: `doc_${idx}.${item.ext}`,
						type: "file" as const,
						extension: item.ext,
						mimeType: item.ext === "pdf" ? "application/pdf" : "text/plain",
						deletedAt: null,
						status: null,
						embeddingModel: null,
						embeddingDimensions: null,
						chunkCount: null,
					}));
					const successMap = new Map(
						filePlan.map((item, idx) => [`node_${idx}`, item.succeeds]),
					);
					const expectedQueued = filePlan.filter((f) => f.succeeds).length;

					const queue: Pick<QueuePort, "enqueue"> = {
						async enqueue(_name, data) {
							const nodeId = (data as { nodeId?: string })?.nodeId ?? "";
							if (!successMap.get(nodeId)) {
								throw new Error(`redis_down_${nodeId}`);
							}
							return undefined;
						},
					};

					const ai = createAiModule({
						db: createIndexerStubDb({ nodeRows }),
						encryptionKey: TEST_ENCRYPTION_KEY,
						queue,
					});

					const rebuildResult = await ai.rebuildWorkspace({ force });
					expect(rebuildResult.totalEligible).toBe(filePlan.length);
					expect(rebuildResult.queuedCount).toBe(expectedQueued);
					expect(rebuildResult.queuedCount).toBeGreaterThanOrEqual(0);
					expect(rebuildResult.queuedCount).toBeLessThanOrEqual(
						filePlan.length,
					);
				}),
				{ numRuns: 100 },
			);

			await fc.assert(
				fc.asyncProperty(
					extArb,
					fc.boolean(),
					fc.boolean(),
					async (ext, force, queueSucceeds) => {
						const nodeRow = {
							id: "single_node_1",
							name: `single.${ext}`,
							type: "file" as const,
							extension: ext,
							mimeType: ext === "pdf" ? "application/pdf" : "text/plain",
							deletedAt: null,
						};
						const queue: Pick<QueuePort, "enqueue"> = {
							async enqueue() {
								if (!queueSucceeds) {
									throw new Error("queue_unavailable");
								}
								return undefined;
							},
						};

						const ai = createAiModule({
							db: createIndexerStubDb({ nodeRows: [nodeRow] }),
							encryptionKey: TEST_ENCRYPTION_KEY,
							queue,
						});

						const triggerResult = await ai.triggerNodeIndex({
							nodeId: nodeRow.id,
							force,
						});
						expect(triggerResult.nodeId).toBe(nodeRow.id);
						expect(triggerResult.enqueued).toBe(queueSucceeds);
					},
				),
				{ numRuns: 100 },
			);
		} finally {
			errorSpy.mockRestore();
		}
	});

	it("缺陷 7：SSE controller.enqueue 写入失败（客户端断连）必立即级联中止上游且不再消费剩余分片", async () => {
		const deltasArb = fc.array(fc.string({ minLength: 1, maxLength: 24 }), {
			minLength: 1,
			maxLength: 15,
		});

		await fc.assert(
			fc.asyncProperty(deltasArb, fc.nat(), async (deltas, rawFailIdx) => {
				const failIndex = rawFailIdx % deltas.length;
				const streamAbort = new AbortController();
				let consumedCount = 0;
				let enqueueCalls = 0;
				let closed = false;

				async function* upstreamEvents(): AsyncGenerator<
					AiChatSseEvent,
					void,
					unknown
				> {
					for (const text of deltas) {
						consumedCount += 1;
						yield { type: "delta", text };
					}
				}

				await pumpAiChatSseEvents({
					events: upstreamEvents(),
					streamAbort,
					enqueue: () => {
						const current = enqueueCalls;
						enqueueCalls += 1;
						if (current === failIndex) {
							throw new TypeError("Controller is already closed");
						}
					},
					close: () => {
						closed = true;
					},
					isClosed: () => closed,
					markClosed: () => {
						closed = true;
					},
				});

				expect(streamAbort.signal.aborted).toBe(true);
				expect(closed).toBe(true);
				expect(consumedCount).toBe(failIndex + 1);
				expect(enqueueCalls).toBe(failIndex + 1);
			}),
			{ numRuns: 100 },
		);
	});

	it("缺陷 8（后端）：任意问题、轮次与命中/拒答场景下，所有 status 事件文案非空且绝不以省略号结尾", async () => {
		const questionArb = fc
			.string({ minLength: 1, maxLength: 60 })
			.filter((s) => s.trim().length > 0);

		await fc.assert(
			fc.asyncProperty(
				questionArb,
				fc.boolean(),
				fc.boolean(),
				async (question, hasHistory, hasRetrievalHits) => {
					const mockFetch: FetchLike = async (url, init) => {
						const urlStr = String(url);
						if (urlStr.endsWith("/embeddings")) {
							return makeEmbeddingResponse();
						}
						const body = JSON.parse(String(init?.body ?? "{}")) as {
							stream?: boolean;
						};
						if (body.stream) {
							return makeChatSseResponse(["根据文档[1]，这是测试回答。"]);
						}
						return makeChatCompletionResponse(`改写后的检索词 ${question}`);
					};

					const ai = createAiModule({
						db: createChatStubDb({ hasHistory, hasRetrievalHits }),
						encryptionKey: TEST_ENCRYPTION_KEY,
						fetch: mockFetch,
					});

					const turn = await ai.streamChat({
						userId: "user_prop_1",
						sessionId: hasHistory ? "sess_prop_1" : undefined,
						question,
					});

					const statusMessages: string[] = [];
					for await (const event of turn.events) {
						if (event.type === "status") {
							statusMessages.push(event.message);
						}
					}

					expect(statusMessages.length).toBeGreaterThanOrEqual(2);
					for (const message of statusMessages) {
						expect(message.trim().length).toBeGreaterThan(0);
						expect(message).not.toMatch(TRAILING_ELLIPSIS_RE);
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	it("缺陷 9：非 AiError 未知异常在编排层与 SSE 传输层均脱敏不泄露原始信息，合法 AiError 准确透传", async () => {
		const sensitiveMessageArb = fc.oneof(
			fc.string({ minLength: 4, maxLength: 80 }).filter((s) => {
				const trimmed = s.trim();
				return (
					trimmed.length >= 4 &&
					!AI_CHAT_SSE_GENERIC_ERROR_MESSAGE.includes(trimmed)
				);
			}),
			fc.constantFrom(
				'relation "ai_document_chunks" does not exist',
				"postgres://admin:super_secret_pwd@10.0.0.8:5432/cloudstorage",
				'column "api_key_encrypted" violates not-null constraint',
				"ECONNREFUSED 127.0.0.1:6379",
			),
		);

		const aiErrorCodeArb = fc.constantFrom<AiErrorCode>(
			AI_ERROR_CODES.AI_UPSTREAM_ERROR,
			AI_ERROR_CODES.AI_UPSTREAM_TIMEOUT,
			AI_ERROR_CODES.AI_UPSTREAM_RATE_LIMITED,
			AI_ERROR_CODES.AI_DIMENSION_MISMATCH,
		);
		const aiErrorMessageArb = fc
			.string({ minLength: 1, maxLength: 60 })
			.filter((s) => s.trim().length > 0);

		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			// 9A. SSE 传输层（apps/server/src/data-plane.ts）非 AiError 脱敏
			await fc.assert(
				fc.asyncProperty(sensitiveMessageArb, async (secretMessage) => {
					const chunks: Uint8Array[] = [];
					let closed = false;
					const streamAbort = new AbortController();

					async function* throwingEvents(): AsyncGenerator<
						AiChatSseEvent,
						void,
						unknown
					> {
						yield {
							type: "status",
							stage: "retrieving",
							message: "正在检索相关文档片段",
						};
						throw new Error(secretMessage);
					}

					await pumpAiChatSseEvents({
						events: throwingEvents(),
						streamAbort,
						enqueue: (chunk) => chunks.push(chunk),
						close: () => {
							closed = true;
						},
						isClosed: () => closed,
						markClosed: () => {
							closed = true;
						},
					});

					const frames = parseSseFrames(chunks);
					const errorFrame = frames.find((f) => f.event === "error");
					expect(errorFrame).toBeDefined();
					expect(errorFrame?.data.code).toBe("INTERNAL_SERVER_ERROR");
					expect(errorFrame?.data.message).toBe(
						AI_CHAT_SSE_GENERIC_ERROR_MESSAGE,
					);
					expect(String(errorFrame?.data.message)).not.toContain(secretMessage);
				}),
				{ numRuns: 100 },
			);

			// 9B. SSE 传输层（apps/server/src/data-plane.ts）合法 AiError 透传
			await fc.assert(
				fc.asyncProperty(
					aiErrorCodeArb,
					aiErrorMessageArb,
					async (code, message) => {
						const chunks: Uint8Array[] = [];
						let closed = false;
						const streamAbort = new AbortController();

						async function* throwingAiError(): AsyncGenerator<
							AiChatSseEvent,
							void,
							unknown
						> {
							yield {
								type: "status",
								stage: "retrieving",
								message: "正在检索相关文档片段",
							};
							throw new AiError(code, message);
						}

						await pumpAiChatSseEvents({
							events: throwingAiError(),
							streamAbort,
							enqueue: (chunk) => chunks.push(chunk),
							close: () => {
								closed = true;
							},
							isClosed: () => closed,
							markClosed: () => {
								closed = true;
							},
						});

						const frames = parseSseFrames(chunks);
						const errorFrame = frames.find((f) => f.event === "error");
						expect(errorFrame).toBeDefined();
						expect(errorFrame?.data.code).toBe(code);
						expect(errorFrame?.data.message).toBe(message);
					},
				),
				{ numRuns: 100 },
			);

			// 9C. 编排层（packages/api/src/ai/chat.ts）非 AiError 脱敏与 AiError 透传
			await fc.assert(
				fc.asyncProperty(
					fc.oneof(
						sensitiveMessageArb.map((secret) => ({
							kind: "unknown" as const,
							secret,
						})),
						fc
							.tuple(aiErrorCodeArb, aiErrorMessageArb)
							.map(([code, message]) => ({
								kind: "ai" as const,
								code,
								message,
							})),
					),
					async (errorCase) => {
						const mockFetch: FetchLike = async (url) => {
							const urlStr = String(url);
							if (urlStr.endsWith("/embeddings")) {
								if (errorCase.kind === "ai") {
									throw new AiError(errorCase.code, errorCase.message);
								}
								return makeEmbeddingResponse();
							}
							return makeChatSseResponse(["不会到达"]);
						};

						const stubDb = createChatStubDb({
							hasHistory: false,
							hasRetrievalHits: true,
						});
						const originalSelect = stubDb.select.bind(stubDb);
						if (errorCase.kind === "unknown") {
							(
								stubDb as unknown as {
									select: (...args: unknown[]) => {
										from: (table: unknown) => unknown;
									};
								}
							).select = (...args: unknown[]) => {
								const base = (
									originalSelect as (...inner: unknown[]) => {
										from: (table: unknown) => unknown;
									}
								)(...args);
								return {
									from(table: unknown) {
										if (table === aiDocumentChunks) {
											throw new Error(errorCase.secret);
										}
										return base.from(table);
									},
								};
							};
						}

						const ai = createAiModule({
							db: stubDb,
							encryptionKey: TEST_ENCRYPTION_KEY,
							fetch: mockFetch,
						});

						const turn = await ai.streamChat({
							userId: "user_prop_1",
							question: "测试异常脱敏",
						});

						const events: AiChatSseEvent[] = [];
						for await (const event of turn.events) {
							events.push(event);
						}

						const errorEvent = events.find((e) => e.type === "error");
						expect(errorEvent).toBeDefined();
						if (errorEvent?.type !== "error") return;

						if (errorCase.kind === "unknown") {
							expect(errorEvent.code).toBe(AI_ERROR_CODES.AI_UPSTREAM_ERROR);
							expect(errorEvent.message).toBe(
								AI_CHAT_SSE_GENERIC_ERROR_MESSAGE,
							);
							expect(errorEvent.message).not.toContain(errorCase.secret);
						} else {
							expect(errorEvent.code).toBe(errorCase.code);
							expect(errorEvent.message).toBe(errorCase.message);
						}
					},
				),
				{ numRuns: 100 },
			);
		} finally {
			errorSpy.mockRestore();
		}
	});
});
