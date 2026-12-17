import {
	deleteUserChatSession,
	getAiChatAvailability,
	getUserChatSessionDetail,
	listUserChatSessions,
	startAiChatStream,
} from "./chat";
import {
	createOpenAiCompatibleClient,
	type OpenAiCompatibleClient,
} from "./client";
import {
	readAiConfigStored,
	resolveAiConfig,
	saveAiConfig,
	toPublicAiConfig,
} from "./config";
import { AI_ERROR_CODES, AiError, isAiError } from "./errors";
import {
	getAiIndexStatusOverview,
	indexDocumentNode,
	rebuildWorkspaceIndexes,
	recoverStaleAiIndexingRecords,
	triggerSingleNodeIndex,
} from "./indexer";
import { retrieveRelevantChunks } from "./retriever";
import type {
	AiChatAvailability,
	AiChatCompletionRequest,
	AiChatCompletionResponse,
	AiChatSessionDetail,
	AiChatSessionSummary,
	AiChatSseEvent,
	AiChatStreamEvent,
	AiChatStreamInput,
	AiConfigPublic,
	AiConfigResolved,
	AiConfigUpdateInput,
	AiConfigUpdateResult,
	AiEmbeddingsRequest,
	AiEmbeddingsResponse,
	AiIndexNodeResult,
	AiIndexStatusOverview,
	AiModuleDeps,
	AiProbeInput,
	AiProbeResult,
	AiRebuildWorkspaceResult,
	AiRecoverStaleIndexingResult,
	AiRetrieveInput,
	AiRetrieveResult,
	AiTriggerNodeIndexResult,
} from "./types";

export { AI_EMBEDDING_COLUMN_DIMENSIONS } from "@cloudstorage/db";
export {
	MAX_CHAT_HISTORY_CHARS,
	MAX_CHAT_HISTORY_TURNS,
	QUERY_REWRITE_MAX_TOKENS,
	QUERY_REWRITE_TIMEOUT_MS,
	REFUSED_PREFIX,
	REFUSED_PREFIX_BUFFER_CHARS,
	RefusedPrefixBuffer,
	reconcileCitations,
	selectConversationHistory,
} from "./chat";
export {
	createOpenAiCompatibleClient,
	normalizeBaseUrl,
	type OpenAiCompatibleClient,
	type OpenAiCompatibleClientDeps,
} from "./client";
export {
	AI_CONFIG_SETTING_KEY,
	DEFAULT_AI_CONFIG_STORED,
	MASKED_API_KEY,
} from "./config";
export {
	type AiIndexableNodeCandidate,
	enqueueAiIndexForNodes,
	enqueueAiIndexForRestoredNodes,
} from "./enqueue";
export {
	AI_ERROR_CODES,
	AiError,
	type AiErrorCode,
	isAiError,
} from "./errors";
export {
	AI_DEFAULT_CHUNK_OVERLAP,
	AI_DEFAULT_CHUNK_SIZE,
	AI_DEFAULT_MAX_FILE_SIZE_MB,
	type AiDocumentKind,
	buildExcerpt,
	classifyAiDocumentKind,
	type DocumentExtractionResult,
	type DocumentExtractor,
	type DocumentExtractorContext,
	type ExtractedChunk,
	estimateTokenCount,
	extractDocument,
	hasDocumentExtractor,
	isAiIndexEligibleNode,
	registerDocumentExtractor,
} from "./extractors";
export { AI_STALE_INDEXING_TIMEOUT_MS } from "./indexer";
export { segmentQueryKeywords } from "./retriever";
export type {
	AiChatAvailability,
	AiChatCompletionRequest,
	AiChatCompletionResponse,
	AiChatMessage,
	AiChatMessageItem,
	AiChatModelConfigPublic,
	AiChatModelConfigResolved,
	AiChatModelConfigStored,
	AiChatSessionDetail,
	AiChatSessionSummary,
	AiChatSseEvent,
	AiChatStreamEvent,
	AiChatStreamInput,
	AiChatStreamStage,
	AiConfigPublic,
	AiConfigResolved,
	AiConfigStored,
	AiConfigUpdateInput,
	AiConfigUpdateResult,
	AiEmbeddingModelConfigPublic,
	AiEmbeddingModelConfigResolved,
	AiEmbeddingModelConfigStored,
	AiEmbeddingsRequest,
	AiEmbeddingsResponse,
	AiIndexNodeResult,
	AiIndexRecentIssue,
	AiIndexStatusOverview,
	AiIndexStatusSummary,
	AiModuleDeps,
	AiNodeIndexStatusItem,
	AiProbeInput,
	AiProbeOverride,
	AiProbeResult,
	AiProbeTarget,
	AiRebuildWorkspaceResult,
	AiRecoverStaleIndexingResult,
	AiRetrievalConfig,
	AiRetrievalHit,
	AiRetrievalScope,
	AiRetrieveInput,
	AiRetrieveResult,
	AiTokenUsage,
	AiTriggerNodeIndexResult,
	FetchLike,
	SleepFn,
} from "./types";

export type AiModule = {
	readonly client: OpenAiCompatibleClient;
	getConfig(): Promise<AiConfigPublic>;
	getResolvedConfig(): Promise<AiConfigResolved>;
	updateConfig(input: AiConfigUpdateInput): Promise<AiConfigUpdateResult>;
	probeConnection(
		input: AiProbeInput,
		options?: { signal?: AbortSignal },
	): Promise<AiProbeResult>;
	chatCompletion(
		request: AiChatCompletionRequest,
	): Promise<AiChatCompletionResponse>;
	chatCompletionStream(
		request: AiChatCompletionRequest,
	): AsyncGenerator<AiChatStreamEvent, void, unknown>;
	createEmbeddings(request: AiEmbeddingsRequest): Promise<AiEmbeddingsResponse>;
	indexNode(input: {
		nodeId: string;
		force?: boolean;
	}): Promise<AiIndexNodeResult>;
	recoverStaleIndexing(options?: {
		requeue?: boolean;
		nodeId?: string;
	}): Promise<AiRecoverStaleIndexingResult>;
	getIndexStatus(input?: {
		nodeIds?: string[];
	}): Promise<AiIndexStatusOverview>;
	triggerNodeIndex(input: {
		nodeId: string;
		force?: boolean;
	}): Promise<AiTriggerNodeIndexResult>;
	rebuildWorkspace(input?: {
		force?: boolean;
	}): Promise<AiRebuildWorkspaceResult>;
	retrieve(input: AiRetrieveInput): Promise<AiRetrieveResult>;
	getChatAvailability(): Promise<AiChatAvailability>;
	listChatSessions(input: {
		offset?: number;
		userId: string;
		limit?: number;
	}): Promise<AiChatSessionSummary[]>;
	getChatSession(input: {
		userId: string;
		sessionId: string;
	}): Promise<AiChatSessionDetail>;
	deleteChatSession(input: {
		userId: string;
		sessionId: string;
	}): Promise<{ deleted: true; sessionId: string }>;
	streamChat(input: AiChatStreamInput): Promise<{
		session: AiChatSessionSummary;
		created: boolean;
		events: AsyncGenerator<AiChatSseEvent, void, unknown>;
	}>;
};

/**
 * AI 深模块：统一封装模型配置加密读写、脱敏输出、连通探活与原生 OpenAI 兼容客户端。
 * 仅在最外层 HTTP 通信边界暴露可选 `fetch` 接缝，不依赖任何 Web 框架、oRPC 或队列框架。
 */
export function createAiModule(deps: AiModuleDeps): AiModule {
	const now = deps.now ?? (() => new Date());
	const client = createOpenAiCompatibleClient({
		fetch: deps.fetch,
		sleep: deps.sleep,
	});

	async function getResolvedConfig(): Promise<AiConfigResolved> {
		const stored = await readAiConfigStored(deps.db);
		return resolveAiConfig(stored, deps.encryptionKey);
	}

	return {
		client,

		async getConfig(): Promise<AiConfigPublic> {
			const stored = await readAiConfigStored(deps.db);
			return toPublicAiConfig(stored);
		},

		getResolvedConfig,

		async updateConfig(
			input: AiConfigUpdateInput,
		): Promise<AiConfigUpdateResult> {
			return saveAiConfig(deps.db, input, {
				encryptionKey: deps.encryptionKey,
				now: now(),
			});
		},

		async probeConnection(
			input: AiProbeInput,
			options?: { signal?: AbortSignal },
		): Promise<AiProbeResult> {
			const resolved = await getResolvedConfig();
			const override = input.override;
			const start = Date.now();

			if (input.target === "chat") {
				const baseUrl = (
					override?.baseUrl !== undefined
						? override.baseUrl
						: resolved.chat.baseUrl
				).trim();
				const apiKey =
					override?.apiKey !== undefined && override.apiKey.trim() !== ""
						? override.apiKey.trim()
						: resolved.chat.apiKey;
				const model = (
					override?.model !== undefined ? override.model : resolved.chat.model
				).trim();
				const timeoutMs = override?.timeoutMs ?? resolved.chat.timeoutMs;

				if (!baseUrl || !model) {
					return {
						ok: false,
						target: "chat",
						latencyMs: 0,
						message: "请先填写对话模型的接口地址与模型标识",
					};
				}

				try {
					const response = await client.chatCompletion({
						baseUrl,
						apiKey,
						model,
						messages: [{ role: "user", content: "Reply with ok." }],
						maxTokens: 8,
						temperature: 0,
						timeoutMs,
						maxRetries: 0,
						signal: options?.signal,
					});
					return {
						ok: true,
						target: "chat",
						latencyMs: response.latencyMs,
						model: response.model,
						usage: response.usage,
						message: `对话模型连通正常（${response.model}，${response.latencyMs}ms）`,
					};
				} catch (error) {
					const latencyMs = Math.max(0, Date.now() - start);
					if (isAiError(error)) {
						return {
							ok: false,
							target: "chat",
							latencyMs,
							statusCode: error.statusCode,
							message: error.message,
						};
					}
					return {
						ok: false,
						target: "chat",
						latencyMs,
						message:
							error instanceof Error && error.message
								? error.message
								: "对话模型连通测试失败",
					};
				}
			}

			const baseUrl = (
				override?.baseUrl !== undefined
					? override.baseUrl
					: resolved.embedding.baseUrl
			).trim();
			const apiKey =
				override?.apiKey !== undefined && override.apiKey.trim() !== ""
					? override.apiKey.trim()
					: resolved.embedding.apiKey;
			const model = (
				override?.model !== undefined
					? override.model
					: resolved.embedding.model
			).trim();
			const timeoutMs = override?.timeoutMs ?? resolved.embedding.timeoutMs;
			const dimensions = override?.dimensions ?? resolved.embedding.dimensions;
			const sendDimensions =
				override?.sendDimensions ?? resolved.embedding.sendDimensions;

			if (!baseUrl || !model) {
				return {
					ok: false,
					target: "embedding",
					latencyMs: 0,
					message: "请先填写向量化模型的接口地址与模型标识",
				};
			}

			try {
				const response = await client.createEmbeddings({
					baseUrl,
					apiKey,
					model,
					input: "connection probe",
					dimensions: sendDimensions ? dimensions : undefined,
					timeoutMs,
					maxRetries: 0,
					signal: options?.signal,
				});
				return {
					ok: true,
					target: "embedding",
					latencyMs: response.latencyMs,
					model: response.model,
					detectedDim: response.detectedDim,
					usage: response.usage,
					message: `向量化模型连通正常（${response.model}，实测 ${response.detectedDim} 维，${response.latencyMs}ms）`,
				};
			} catch (error) {
				const latencyMs = Math.max(0, Date.now() - start);
				if (isAiError(error)) {
					return {
						ok: false,
						target: "embedding",
						latencyMs,
						statusCode: error.statusCode,
						message: error.message,
					};
				}
				return {
					ok: false,
					target: "embedding",
					latencyMs,
					message:
						error instanceof Error && error.message
							? error.message
							: "向量化模型连通测试失败",
				};
			}
		},

		chatCompletion: (request) => client.chatCompletion(request),
		chatCompletionStream: (request) => client.chatCompletionStream(request),
		createEmbeddings: (request) => client.createEmbeddings(request),
		indexNode: (input) =>
			indexDocumentNode(
				{
					db: deps.db,
					encryptionKey: deps.encryptionKey,
					client,
					storage: deps.storage,
					queue: deps.queue,
					now,
				},
				input,
			),
		recoverStaleIndexing: (options) =>
			recoverStaleAiIndexingRecords(
				{
					db: deps.db,
					queue: deps.queue,
					now,
				},
				options,
			),
		getIndexStatus: (input) =>
			getAiIndexStatusOverview(
				{
					db: deps.db,
					encryptionKey: deps.encryptionKey,
				},
				input,
			),
		triggerNodeIndex: (input) =>
			triggerSingleNodeIndex(
				{
					db: deps.db,
					encryptionKey: deps.encryptionKey,
					client,
					storage: deps.storage,
					queue: deps.queue,
					now,
				},
				input,
			),
		rebuildWorkspace: (input) =>
			rebuildWorkspaceIndexes(
				{
					db: deps.db,
					encryptionKey: deps.encryptionKey,
					client,
					storage: deps.storage,
					queue: deps.queue,
					now,
				},
				input,
			),
		retrieve: (input) =>
			retrieveRelevantChunks(
				{
					db: deps.db,
					encryptionKey: deps.encryptionKey,
					client,
				},
				input,
			),
		getChatAvailability: () =>
			getAiChatAvailability({
				db: deps.db,
			}),
		listChatSessions: (input) =>
			listUserChatSessions(
				{
					db: deps.db,
				},
				input,
			),
		getChatSession: (input) =>
			getUserChatSessionDetail(
				{
					db: deps.db,
				},
				input,
			),
		deleteChatSession: (input) =>
			deleteUserChatSession(
				{
					db: deps.db,
				},
				input,
			),
		streamChat: (input) =>
			startAiChatStream(
				{
					db: deps.db,
					encryptionKey: deps.encryptionKey,
					client,
					now,
				},
				input,
			),
	};
}

export function mapAiErrorToBadRequestMessage(error: unknown): string {
	if (isAiError(error)) return error.message;
	if (error instanceof Error && error.message) return error.message;
	return "AI 操作失败";
}

export function assertAiEnabled(config: AiConfigResolved): void {
	if (!config.enabled) {
		throw new AiError(AI_ERROR_CODES.AI_DISABLED, "AI 问答功能尚未启用");
	}
}
