import type { AiDocumentIndexStatus, Database } from "@cloudstorage/db";

import type { QueuePort, StorageService } from "../context";

/**
 * 外部 OpenAI 兼容协议 HTTP 出口的唯一测试接缝。
 */
export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export type AiChatModelConfigStored = {
	baseUrl: string;
	apiKeyEncrypted: string | null;
	model: string;
	timeoutMs: number;
};

export type AiEmbeddingModelConfigStored = {
	baseUrl: string;
	apiKeyEncrypted: string | null;
	model: string;
	dimensions: number;
	timeoutMs: number;
};

export type AiRetrievalConfig = {
	topK: number;
	minSimilarity: number;
	maxFileSizeMb: number;
};

export type AiConfigStored = {
	enabled: boolean;
	chat: AiChatModelConfigStored;
	embedding: AiEmbeddingModelConfigStored;
	retrieval: AiRetrievalConfig;
	updatedAt?: string;
};

export type AiChatModelConfigPublic = {
	baseUrl: string;
	apiKeyConfigured: boolean;
	apiKeyMasked: string | null;
	model: string;
	timeoutMs: number;
};

export type AiEmbeddingModelConfigPublic = {
	baseUrl: string;
	apiKeyConfigured: boolean;
	apiKeyMasked: string | null;
	model: string;
	dimensions: number;
	timeoutMs: number;
};

export type AiConfigPublic = {
	enabled: boolean;
	chat: AiChatModelConfigPublic;
	embedding: AiEmbeddingModelConfigPublic;
	retrieval: AiRetrievalConfig;
	configured: boolean;
	updatedAt: string | null;
};

export type AiChatModelConfigResolved = {
	baseUrl: string;
	apiKey: string;
	model: string;
	timeoutMs: number;
};

export type AiEmbeddingModelConfigResolved = {
	baseUrl: string;
	apiKey: string;
	model: string;
	dimensions: number;
	timeoutMs: number;
};

export type AiConfigResolved = {
	enabled: boolean;
	chat: AiChatModelConfigResolved;
	embedding: AiEmbeddingModelConfigResolved;
	retrieval: AiRetrievalConfig;
	updatedAt: string | null;
};

export type AiConfigUpdateInput = {
	enabled: boolean;
	chat: {
		baseUrl: string;
		apiKey?: string;
		model: string;
		timeoutMs: number;
	};
	embedding: {
		baseUrl: string;
		apiKey?: string;
		model: string;
		dimensions: number;
		timeoutMs: number;
	};
	retrieval: AiRetrievalConfig;
};

export type AiConfigUpdateResult = {
	config: AiConfigPublic;
	embeddingModelChanged: boolean;
	embeddingDimensionsChanged: boolean;
	needsRebuild: boolean;
};

export type AiProbeTarget = "chat" | "embedding";

export type AiProbeOverride = {
	baseUrl?: string;
	apiKey?: string;
	model?: string;
	dimensions?: number;
	timeoutMs?: number;
};

export type AiProbeInput = {
	target: AiProbeTarget;
	override?: AiProbeOverride;
};

export type AiTokenUsage = {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
};

export type AiProbeResult = {
	ok: boolean;
	target: AiProbeTarget;
	latencyMs: number;
	message: string;
	model?: string;
	detectedDim?: number;
	usage?: AiTokenUsage;
	statusCode?: number;
};

export type AiChatMessage = {
	role: "system" | "user" | "assistant";
	content: string;
};

export type AiChatCompletionRequest = {
	baseUrl: string;
	apiKey: string;
	model: string;
	messages: AiChatMessage[];
	temperature?: number;
	maxTokens?: number;
	timeoutMs?: number;
	maxRetries?: number;
	signal?: AbortSignal;
};

export type AiChatCompletionResponse = {
	content: string;
	model: string;
	usage?: AiTokenUsage;
	latencyMs: number;
};

export type AiChatStreamEvent =
	| { type: "delta"; text: string }
	| { type: "done"; model: string; usage?: AiTokenUsage; latencyMs: number };

export type AiEmbeddingsRequest = {
	baseUrl: string;
	apiKey: string;
	model: string;
	input: string | string[];
	dimensions?: number;
	timeoutMs?: number;
	maxRetries?: number;
	signal?: AbortSignal;
};

export type AiEmbeddingsResponse = {
	embeddings: number[][];
	detectedDim: number;
	model: string;
	usage?: AiTokenUsage;
	latencyMs: number;
};

export type AiIndexNodeResult =
	| { status: "ready"; chunkCount: number; reused: boolean }
	| { status: "skipped"; reason: string }
	| { status: "failed"; reason: string }
	| { status: "aborted"; reason: string };

export type AiIndexStatusSummary = {
	enabled: boolean;
	embeddingModel: string;
	embeddingDimensions: number;
	totalEligibleFiles: number;
	ready: number;
	pending: number;
	indexing: number;
	failed: number;
	skipped: number;
	unindexed: number;
	staleModel: number;
	totalChunks: number;
	needsRebuild: boolean;
};

export type AiNodeIndexStatusItem = {
	nodeId: string;
	status: AiDocumentIndexStatus | "unindexed";
	embeddingModel: string | null;
	embeddingDimensions: number | null;
	chunkCount: number;
	error: string | null;
	indexedAt: string | null;
	updatedAt: string | null;
	currentModelMatched: boolean;
};

export type AiIndexRecentIssue = {
	nodeId: string;
	fileName: string;
	status: "failed" | "skipped";
	error: string | null;
	updatedAt: string;
};

export type AiIndexStatusOverview = {
	summary: AiIndexStatusSummary;
	items: Record<string, AiNodeIndexStatusItem>;
	recentIssues: AiIndexRecentIssue[];
};

export type AiTriggerNodeIndexResult = {
	nodeId: string;
	status: AiDocumentIndexStatus;
	enqueued: boolean;
};

export type AiRebuildWorkspaceResult = {
	queuedCount: number;
	skippedAlreadyReadyCount: number;
	skippedInProgressCount: number;
	totalEligible: number;
	recoveredStaleCount: number;
};

export type AiRecoverStaleIndexingResult = {
	recoveredNodeIds: string[];
};

export type AiModuleDeps = {
	db: Database;
	encryptionKey: string;
	storage?: StorageService;
	queue?: Pick<QueuePort, "enqueue">;
	fetch?: FetchLike;
	now?: () => Date;
	sleep?: SleepFn;
};
