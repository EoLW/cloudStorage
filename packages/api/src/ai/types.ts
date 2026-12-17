import type {
	AiChatCitation,
	AiChatMessageRole,
	AiChatMessageStatus,
	AiChatScopeType,
	AiChatTokenUsage,
	AiChunkLocator,
	AiDocumentIndexStatus,
	Database,
} from "@cloudstorage/db";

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
	sendDimensions?: boolean;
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
	sendDimensions: boolean;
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
	sendDimensions: boolean;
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
		sendDimensions?: boolean;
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
	sendDimensions?: boolean;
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
	failedCount: number;
	skippedAlreadyReadyCount: number;
	skippedInProgressCount: number;
	totalEligible: number;
	recoveredStaleCount: number;
};

export type AiRecoverStaleIndexingResult = {
	recoveredNodeIds: string[];
};

export type AiRetrievalScope = {
	scopeType: AiChatScopeType;
	scopeNodeId?: string | null;
};

export type AiRetrieveInput = {
	query: string;
	scope: AiRetrievalScope;
	/** 限定检索作用域的上界，每次召回都按当前父子关系求交集。 */
	withinFolderId?: string;
	topK?: number;
	minSimilarity?: number;
	signal?: AbortSignal;
};

export type AiRetrievalHit = {
	chunkId: string;
	nodeId: string;
	nodeName: string;
	mimeType: string | null;
	extension: string | null;
	size: number;
	chunkIndex: number;
	content: string;
	locator: AiChunkLocator;
	score: number;
	vectorScore: number | null;
	keywordScore: number | null;
};

export type AiRetrieveResult = {
	hits: AiRetrievalHit[];
	shortCircuited: boolean;
	vectorCandidateCount: number;
	keywordCandidateCount: number;
};

export type AiChatStreamStage = "rewriting" | "retrieving" | "generating";

export type AiChatSessionSummary = {
	id: string;
	title: string;
	scopeType: AiChatScopeType;
	scopeNodeId: string | null;
	scopeNodeName: string | null;
	readOnly: boolean;
	readOnlyReason: string | null;
	messageCount: number;
	createdAt: string;
	updatedAt: string;
};

export type AiChatMessageItem = {
	id: string;
	sessionId: string;
	role: AiChatMessageRole;
	status: AiChatMessageStatus;
	content: string;
	citations: AiChatCitation[];
	model: string | null;
	usage: AiChatTokenUsage | null;
	createdAt: string;
};

export type AiChatSessionDetail = {
	session: AiChatSessionSummary;
	messages: AiChatMessageItem[];
};

export type AiChatAvailability = {
	enabled: boolean;
	configured: boolean;
};

export type AiChatStreamInput = {
	userId: string;
	sessionId?: string;
	question: string;
	scopeType?: AiChatScopeType;
	scopeNodeId?: string | null;
	signal?: AbortSignal;
};

export type AiChatSseEvent =
	| {
			type: "session";
			session: AiChatSessionSummary;
			created: boolean;
	  }
	| {
			type: "status";
			stage: AiChatStreamStage;
			message: string;
	  }
	| {
			type: "citations";
			citations: AiChatCitation[];
	  }
	| {
			type: "delta";
			text: string;
	  }
	| {
			type: "done";
			sessionId: string;
			messageId: string;
			status: Extract<AiChatMessageStatus, "completed" | "refused" | "aborted">;
			content: string;
			citations: AiChatCitation[];
			model: string | null;
			usage: AiChatTokenUsage | null;
	  }
	| {
			type: "error";
			code: string;
			message: string;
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
