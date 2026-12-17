import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";

import {
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	aiDocumentChunks,
	aiDocumentIndexes,
	and,
	type Database,
	driveNodes,
	eq,
	inArray,
	isNull,
	lt,
	ne,
	or,
	sql,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";

import type { QueuePort, StorageService } from "../context";
import { createObjectModule, isObjectError } from "../objects";
import type { OpenAiCompatibleClient } from "./client";
import {
	DEFAULT_AI_CONFIG_STORED,
	readAiConfigStored,
	readReadyRetrievalConfig,
} from "./config";
import { enqueueNodeIndexJobs, markNodesPendingIndex } from "./enqueue";
import { AI_ERROR_CODES, AiError, isAiError } from "./errors";
import {
	classifyAiDocumentKind,
	type ExtractedChunk,
	extractDocument,
	hasDocumentExtractor,
	isAiIndexEligibleNode,
} from "./extractors";
import type {
	AiIndexNodeResult,
	AiIndexRecentIssue,
	AiIndexStatusOverview,
	AiNodeIndexStatusItem,
	AiRebuildWorkspaceResult,
	AiRecoverStaleIndexingResult,
	AiTriggerNodeIndexResult,
} from "./types";

export const AI_STALE_INDEXING_TIMEOUT_MS = 10 * 60 * 1000;
const EMBEDDING_BATCH_SIZE = 16;
const EMBEDDING_BATCH_MAX_CHARS = 12_000;
const MAX_ERROR_MESSAGE_LENGTH = 500;
const MAX_RECENT_ISSUES = 20;

export type AiIndexerDeps = {
	db: Database;
	encryptionKey: string;
	client: OpenAiCompatibleClient;
	storage?: StorageService;
	queue?: Pick<QueuePort, "enqueue">;
	now: () => Date;
};

function newChunkId(): string {
	return `chunk_${randomUUID().replace(/-/g, "")}`;
}

function truncateErrorMessage(message: string): string {
	const trimmed = message.trim();
	if (trimmed.length <= MAX_ERROR_MESSAGE_LENGTH) return trimmed;
	return `${trimmed.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`;
}

function isRetryableIndexingError(error: unknown): boolean {
	if (isObjectError(error)) {
		return error.code === "object_read_failed";
	}
	if (isAiError(error)) {
		if (
			error.code === AI_ERROR_CODES.AI_UPSTREAM_TIMEOUT ||
			error.code === AI_ERROR_CODES.AI_UPSTREAM_RATE_LIMITED
		) {
			return true;
		}
		if (error.code === AI_ERROR_CODES.AI_UPSTREAM_ERROR) {
			return (
				error.statusCode === undefined ||
				error.statusCode === 408 ||
				error.statusCode >= 500
			);
		}
		return false;
	}
	return false;
}

async function readStreamWithByteLimit(
	stream: Readable,
	maxBytes: number,
): Promise<{ exceeded: true } | { exceeded: false; buffer: Buffer }> {
	const chunks: Buffer[] = [];
	let totalBytes = 0;

	try {
		for await (const raw of stream) {
			const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
			totalBytes += buf.length;
			if (totalBytes > maxBytes) {
				stream.destroy();
				return { exceeded: true };
			}
			chunks.push(buf);
		}
		return { exceeded: false, buffer: Buffer.concat(chunks, totalBytes) };
	} catch (error) {
		stream.destroy();
		throw error;
	}
}

function buildEmbeddingBatches(chunks: ExtractedChunk[]): ExtractedChunk[][] {
	const batches: ExtractedChunk[][] = [];
	let current: ExtractedChunk[] = [];
	let currentChars = 0;

	for (const chunk of chunks) {
		const nextChars = currentChars + chunk.content.length;
		if (
			current.length >= EMBEDDING_BATCH_SIZE ||
			(current.length > 0 && nextChars > EMBEDDING_BATCH_MAX_CHARS)
		) {
			batches.push(current);
			current = [];
			currentChars = 0;
		}
		current.push(chunk);
		currentChars += chunk.content.length;
	}

	if (current.length > 0) {
		batches.push(current);
	}
	return batches;
}

async function upsertIndexTerminalState(
	db: Database,
	input: {
		nodeId: string;
		status: "skipped" | "failed";
		reason: string;
		contentSha256?: string | null;
		embeddingModel?: string | null;
		embeddingDimensions?: number | null;
		timestamp: Date;
	},
): Promise<void> {
	const message = truncateErrorMessage(input.reason);
	await db.transaction(async (tx) => {
		const [node] = await tx
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(eq(driveNodes.id, input.nodeId))
			.limit(1);
		if (!node) return;

		await tx
			.delete(aiDocumentChunks)
			.where(eq(aiDocumentChunks.nodeId, input.nodeId));
		await tx
			.insert(aiDocumentIndexes)
			.values({
				nodeId: input.nodeId,
				status: input.status,
				contentSha256: input.contentSha256 ?? null,
				embeddingModel: input.embeddingModel ?? null,
				embeddingDimensions: input.embeddingDimensions ?? null,
				chunkCount: 0,
				error: message,
				indexedAt: null,
				createdAt: input.timestamp,
				updatedAt: input.timestamp,
			})
			.onConflictDoUpdate({
				target: aiDocumentIndexes.nodeId,
				set: {
					status: input.status,
					contentSha256: input.contentSha256 ?? null,
					embeddingModel: input.embeddingModel ?? null,
					embeddingDimensions: input.embeddingDimensions ?? null,
					chunkCount: 0,
					error: message,
					indexedAt: null,
					updatedAt: input.timestamp,
				},
			});
	});
}

async function tryReuseCrossNodeChunks(
	db: Database,
	input: {
		nodeId: string;
		contentSha256: string;
		embeddingModel: string;
		embeddingDimensions: number;
		timestamp: Date;
	},
): Promise<{ reused: true; chunkCount: number } | { reused: false }> {
	const donors = await db
		.select({ nodeId: aiDocumentIndexes.nodeId })
		.from(aiDocumentIndexes)
		.where(
			and(
				eq(aiDocumentIndexes.status, "ready"),
				eq(aiDocumentIndexes.contentSha256, input.contentSha256),
				eq(aiDocumentIndexes.embeddingModel, input.embeddingModel),
				eq(aiDocumentIndexes.embeddingDimensions, input.embeddingDimensions),
				ne(aiDocumentIndexes.nodeId, input.nodeId),
			),
		)
		.limit(5);

	for (const donor of donors) {
		const donorChunks = await db
			.select({
				chunkIndex: aiDocumentChunks.chunkIndex,
				content: aiDocumentChunks.content,
				tokenCount: aiDocumentChunks.tokenCount,
				locator: aiDocumentChunks.locator,
				embedding: aiDocumentChunks.embedding,
			})
			.from(aiDocumentChunks)
			.where(eq(aiDocumentChunks.nodeId, donor.nodeId));
		if (donorChunks.length === 0) continue;

		const persisted = await db.transaction(async (tx) => {
			const [freshNode] = await tx
				.select({ id: driveNodes.id, deletedAt: driveNodes.deletedAt })
				.from(driveNodes)
				.where(eq(driveNodes.id, input.nodeId))
				.limit(1);
			if (!freshNode || freshNode.deletedAt !== null) {
				return false;
			}

			await tx
				.delete(aiDocumentChunks)
				.where(eq(aiDocumentChunks.nodeId, input.nodeId));
			await tx.insert(aiDocumentChunks).values(
				donorChunks.map((chunk) => ({
					id: newChunkId(),
					nodeId: input.nodeId,
					chunkIndex: chunk.chunkIndex,
					content: chunk.content,
					tokenCount: chunk.tokenCount,
					locator: chunk.locator,
					embedding: chunk.embedding,
					createdAt: input.timestamp,
				})),
			);
			await tx
				.insert(aiDocumentIndexes)
				.values({
					nodeId: input.nodeId,
					status: "ready",
					contentSha256: input.contentSha256,
					embeddingModel: input.embeddingModel,
					embeddingDimensions: input.embeddingDimensions,
					chunkCount: donorChunks.length,
					error: null,
					indexedAt: input.timestamp,
					createdAt: input.timestamp,
					updatedAt: input.timestamp,
				})
				.onConflictDoUpdate({
					target: aiDocumentIndexes.nodeId,
					set: {
						status: "ready",
						contentSha256: input.contentSha256,
						embeddingModel: input.embeddingModel,
						embeddingDimensions: input.embeddingDimensions,
						chunkCount: donorChunks.length,
						error: null,
						indexedAt: input.timestamp,
						updatedAt: input.timestamp,
					},
				});
			return true;
		});

		if (persisted) {
			return { reused: true, chunkCount: donorChunks.length };
		}
		return { reused: false };
	}

	return { reused: false };
}

type IndexQueueDeps = Pick<
	AiIndexerDeps,
	"db" | "encryptionKey" | "queue" | "now"
>;

function requireIndexQueue({ queue }: IndexQueueDeps) {
	if (!queue) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"后台任务队列不可用，无法提交索引任务",
		);
	}
	return queue;
}

function staleBefore(now: Date) {
	return new Date(now.getTime() - AI_STALE_INDEXING_TIMEOUT_MS);
}

// Worker 启动回收和执行任务时，配置未就绪应静默退出，数据库异常仍交给队列处理。
async function readWorkerConfig(deps: IndexQueueDeps) {
	try {
		return await readReadyRetrievalConfig(deps);
	} catch (error) {
		if (isAiError(error)) return null;
		throw error;
	}
}

export type IndexIfMissing = {
	size: number;
	checkAccess: (tx: Pick<Database, "select">) => Promise<void>;
};

export async function requestDocumentIndex(
	deps: IndexQueueDeps,
	nodeId: string,
	{ size, checkAccess }: IndexIfMissing,
) {
	const { retrieval } = await readReadyRetrievalConfig(deps);
	const queue = requireIndexQueue(deps);
	if (size > retrieval.maxFileSizeMb * 1024 * 1024) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			`文件超过后台索引上限 ${retrieval.maxFileSizeMb} MB`,
		);
	}

	// 在同一事务内锁定授权父链并抢占任务，提交后再通知 Worker，避免读取未提交的索引状态。
	const claimed = await deps.db.transaction(async (tx) => {
		await checkAccess(tx);
		const now = deps.now();
		const { status, updatedAt } = aiDocumentIndexes;
		// 仅抢占失败、缺失分块或已超时的记录，保留并发写入的就绪分块和跳过原因。
		const [row] = await tx
			.insert(aiDocumentIndexes)
			.values({ nodeId, status: "pending", updatedAt: now })
			.onConflictDoUpdate({
				target: aiDocumentIndexes.nodeId,
				set: { status: "pending", updatedAt: now, error: null },
				setWhere: or(
					eq(status, "failed"),
					and(
						eq(status, "ready"),
						sql`not exists (select 1 from ${aiDocumentChunks} where ${aiDocumentChunks.nodeId}=${nodeId})`,
					),
					and(
						inArray(status, ["pending", "indexing"]),
						lt(updatedAt, staleBefore(now)),
					),
				),
			})
			.returning({ nodeId: aiDocumentIndexes.nodeId });
		return row;
	});
	if (!claimed) return false;
	const { failedCount } = await enqueueNodeIndexJobs(deps.db, queue, [nodeId]);
	if (failedCount)
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"后台索引任务入队失败，请重试",
		);
	return true;
}

export async function recoverStaleAiIndexingRecords(
	deps: IndexQueueDeps,
	options?: { requeue?: boolean; nodeId?: string },
): Promise<AiRecoverStaleIndexingResult> {
	const currentTime = deps.now();
	const cutoff = staleBefore(currentTime);

	const conditions = [
		eq(aiDocumentIndexes.status, "indexing"),
		lt(aiDocumentIndexes.updatedAt, cutoff),
	];
	if (options?.nodeId) {
		conditions.push(eq(aiDocumentIndexes.nodeId, options.nodeId));
	}

	const queue = options?.requeue === false ? undefined : deps.queue;
	const unavailable = queue && !(await readWorkerConfig(deps));

	const recovered = await deps.db
		.update(aiDocumentIndexes)
		.set({
			status: unavailable ? "failed" : "pending",
			error: unavailable
				? "索引任务超时，待向量化模型就绪后重试"
				: "索引任务执行超时，已自动回收等待重试",
			updatedAt: currentTime,
		})
		.where(and(...conditions))
		.returning({ nodeId: aiDocumentIndexes.nodeId });
	if (!recovered.length) return { recoveredNodeIds: [] };
	const staleIds = recovered.map((row) => row.nodeId);

	const activeNodes = await deps.db
		.select({ id: driveNodes.id })
		.from(driveNodes)
		.where(
			and(
				inArray(driveNodes.id, staleIds),
				eq(driveNodes.type, "file"),
				isNull(driveNodes.deletedAt),
			),
		);
	const recoveredNodeIds = activeNodes.map((row) => row.id);

	if (queue && !unavailable && recoveredNodeIds.length > 0) {
		await enqueueNodeIndexJobs(deps.db, queue, recoveredNodeIds, {
			logPrefix: "[ai-recovery]",
		});
	}

	return { recoveredNodeIds };
}

export async function indexDocumentNode(
	deps: AiIndexerDeps,
	input: { nodeId: string; force?: boolean },
): Promise<AiIndexNodeResult> {
	const nodeId = input.nodeId.trim();
	if (!nodeId) {
		return { status: "aborted", reason: "missing_node_id" };
	}

	const resolved = await readWorkerConfig(deps);
	if (!resolved) {
		// 队列已消费该任务。解除等待状态，避免恢复配置后误报仍在处理中。
		await deps.db
			.update(aiDocumentIndexes)
			.set({
				status: "failed",
				error: "AI 未启用或向量化模型未就绪，恢复配置后可重试",
				updatedAt: deps.now(),
			})
			.where(
				and(
					eq(aiDocumentIndexes.nodeId, nodeId),
					eq(aiDocumentIndexes.status, "pending"),
				),
			);
		return { status: "aborted", reason: "ai_disabled" };
	}
	const embeddingModel = resolved.embedding.model.trim();
	const embeddingBaseUrl = resolved.embedding.baseUrl.trim();

	// 目标节点不存在、已进入回收站或非文件节点时静默退出。
	const [node] = await deps.db
		.select()
		.from(driveNodes)
		.where(eq(driveNodes.id, nodeId))
		.limit(1);
	if (!node || node.deletedAt !== null || node.type !== "file") {
		return {
			status: "aborted",
			reason: node?.deletedAt ? "node_deleted" : "node_missing",
		};
	}

	const currentTime = deps.now();
	const kind = classifyAiDocumentKind(node);
	if (!kind || !hasDocumentExtractor(kind)) {
		const reason = "当前文件格式暂不支持文档索引";
		await upsertIndexTerminalState(deps.db, {
			nodeId,
			status: "skipped",
			reason,
			timestamp: currentTime,
		});
		return { status: "skipped", reason };
	}

	const maxFileSizeMb = resolved.retrieval.maxFileSizeMb;
	const maxFileSizeBytes = maxFileSizeMb * 1024 * 1024;
	if (Number(node.size) > maxFileSizeBytes) {
		const reason = `文件体积超过 ${maxFileSizeMb}MB 上限，已跳过索引`;
		await upsertIndexTerminalState(deps.db, {
			nodeId,
			status: "skipped",
			reason,
			embeddingModel,
			embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
			timestamp: currentTime,
		});
		return { status: "skipped", reason };
	}

	if (!input.force) {
		const [existing] = await deps.db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, nodeId))
			.limit(1);
		if (
			existing?.status === "ready" &&
			existing.embeddingModel === embeddingModel &&
			existing.embeddingDimensions === AI_EMBEDDING_COLUMN_DIMENSIONS &&
			existing.chunkCount > 0
		) {
			const [chunkCheck] = await deps.db
				.select({ id: aiDocumentChunks.id })
				.from(aiDocumentChunks)
				.where(eq(aiDocumentChunks.nodeId, nodeId))
				.limit(1);
			if (chunkCheck) {
				return {
					status: "ready",
					chunkCount: existing.chunkCount,
					reused: true,
				};
			}
		}
	}

	if (!deps.storage) {
		throw new Error("执行文档索引需要注入 storage 服务端口");
	}

	const objectModule = createObjectModule({
		db: deps.db,
		storage: deps.storage,
		now: deps.now,
	});

	let buffer: Buffer;
	try {
		const { object } = await objectModule.readObject(nodeId);
		const readResult = await readStreamWithByteLimit(
			object.stream,
			maxFileSizeBytes,
		);
		if (readResult.exceeded) {
			const reason = `文件体积超过 ${maxFileSizeMb}MB 上限，已跳过索引`;
			await upsertIndexTerminalState(deps.db, {
				nodeId,
				status: "skipped",
				reason,
				embeddingModel,
				embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timestamp: deps.now(),
			});
			return { status: "skipped", reason };
		}
		buffer = readResult.buffer;
	} catch (error) {
		if (isObjectError(error)) {
			if (error.code === "node_not_found" || error.code === "node_deleted") {
				return { status: "aborted", reason: error.code };
			}
			await upsertIndexTerminalState(deps.db, {
				nodeId,
				status: "failed",
				reason: error.message,
				embeddingModel,
				embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timestamp: deps.now(),
			});
			if (isRetryableIndexingError(error)) {
				throw error;
			}
			return { status: "failed", reason: error.message };
		}
		throw error;
	}

	const contentSha256 = sha256Hex(buffer);
	const indexingTimestamp = deps.now();

	await deps.db
		.insert(aiDocumentIndexes)
		.values({
			nodeId,
			status: "indexing",
			contentSha256,
			embeddingModel,
			embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
			error: null,
			createdAt: indexingTimestamp,
			updatedAt: indexingTimestamp,
		})
		.onConflictDoUpdate({
			target: aiDocumentIndexes.nodeId,
			set: {
				status: "indexing",
				contentSha256,
				embeddingModel,
				embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				error: null,
				updatedAt: indexingTimestamp,
			},
		});

	// 跨节点指纹复用（同一模型与维度下零模型调用费用）
	if (!input.force) {
		const reused = await tryReuseCrossNodeChunks(deps.db, {
			nodeId,
			contentSha256,
			embeddingModel,
			embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
			timestamp: deps.now(),
		});
		if (reused.reused) {
			return {
				status: "ready",
				chunkCount: reused.chunkCount,
				reused: true,
			};
		}
	}

	const extraction = await extractDocument({
		nodeName: node.name,
		extension: node.extension,
		mimeType: node.mimeType,
		buffer,
		maxFileSizeMb,
	});

	if (extraction.status !== "ok") {
		await upsertIndexTerminalState(deps.db, {
			nodeId,
			status: extraction.status,
			reason: extraction.reason,
			contentSha256,
			embeddingModel,
			embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
			timestamp: deps.now(),
		});
		return { status: extraction.status, reason: extraction.reason };
	}

	const batches = buildEmbeddingBatches(extraction.chunks);
	const allEmbeddings: number[][] = [];

	try {
		for (const batch of batches) {
			const resp = await deps.client.createEmbeddings({
				baseUrl: embeddingBaseUrl,
				apiKey: resolved.embedding.apiKey,
				model: embeddingModel,
				input: batch.map((chunk) => chunk.content),
				dimensions: resolved.embedding.sendDimensions
					? AI_EMBEDDING_COLUMN_DIMENSIONS
					: undefined,
				timeoutMs: resolved.embedding.timeoutMs,
			});

			if (resp.detectedDim !== AI_EMBEDDING_COLUMN_DIMENSIONS) {
				const reason = `向量化模型返回维度（${resp.detectedDim}）与数据库列维度（${AI_EMBEDDING_COLUMN_DIMENSIONS}）不一致`;
				await upsertIndexTerminalState(deps.db, {
					nodeId,
					status: "failed",
					reason,
					contentSha256,
					embeddingModel,
					embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
					timestamp: deps.now(),
				});
				return { status: "failed", reason };
			}
			if (resp.embeddings.length !== batch.length) {
				const reason = "向量化模型返回的向量数量与请求分块数量不匹配";
				await upsertIndexTerminalState(deps.db, {
					nodeId,
					status: "failed",
					reason,
					contentSha256,
					embeddingModel,
					embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
					timestamp: deps.now(),
				});
				return { status: "failed", reason };
			}

			allEmbeddings.push(...resp.embeddings);
		}
	} catch (error) {
		const message =
			error instanceof Error && error.message
				? error.message
				: "文档向量化失败";
		await upsertIndexTerminalState(deps.db, {
			nodeId,
			status: "failed",
			reason: message,
			contentSha256,
			embeddingModel,
			embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
			timestamp: deps.now(),
		});
		if (isRetryableIndexingError(error)) {
			throw error;
		}
		return { status: "failed", reason: message };
	}

	const finishTimestamp = deps.now();
	const persisted = await deps.db.transaction(async (tx) => {
		const [freshNode] = await tx
			.select({ id: driveNodes.id, deletedAt: driveNodes.deletedAt })
			.from(driveNodes)
			.where(eq(driveNodes.id, nodeId))
			.limit(1);
		if (!freshNode || freshNode.deletedAt !== null) {
			return false;
		}

		await tx
			.delete(aiDocumentChunks)
			.where(eq(aiDocumentChunks.nodeId, nodeId));
		await tx.insert(aiDocumentChunks).values(
			extraction.chunks.map((chunk, index) => ({
				id: newChunkId(),
				nodeId,
				chunkIndex: chunk.chunkIndex,
				content: chunk.content,
				tokenCount: chunk.tokenCount,
				locator: chunk.locator,
				embedding: allEmbeddings[index] ?? [],
				createdAt: finishTimestamp,
			})),
		);
		await tx
			.insert(aiDocumentIndexes)
			.values({
				nodeId,
				status: "ready",
				contentSha256,
				embeddingModel,
				embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				chunkCount: extraction.chunks.length,
				error: null,
				indexedAt: finishTimestamp,
				createdAt: finishTimestamp,
				updatedAt: finishTimestamp,
			})
			.onConflictDoUpdate({
				target: aiDocumentIndexes.nodeId,
				set: {
					status: "ready",
					contentSha256,
					embeddingModel,
					embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
					chunkCount: extraction.chunks.length,
					error: null,
					indexedAt: finishTimestamp,
					updatedAt: finishTimestamp,
				},
			});
		return true;
	});

	if (!persisted) {
		return { status: "aborted", reason: "node_deleted_during_indexing" };
	}

	return {
		status: "ready",
		chunkCount: extraction.chunks.length,
		reused: false,
	};
}

export async function getAiIndexStatusOverview(
	deps: Pick<AiIndexerDeps, "db">,
	input?: { nodeIds?: string[] },
): Promise<AiIndexStatusOverview> {
	const config =
		(await readAiConfigStored(deps.db)) ?? DEFAULT_AI_CONFIG_STORED;
	const currentModel = config.embedding.model.trim();

	const rows = await deps.db
		.select({
			nodeId: driveNodes.id,
			name: driveNodes.name,
			type: driveNodes.type,
			extension: driveNodes.extension,
			mimeType: driveNodes.mimeType,
			status: aiDocumentIndexes.status,
			embeddingModel: aiDocumentIndexes.embeddingModel,
			embeddingDimensions: aiDocumentIndexes.embeddingDimensions,
			chunkCount: aiDocumentIndexes.chunkCount,
			error: aiDocumentIndexes.error,
			indexedAt: aiDocumentIndexes.indexedAt,
			updatedAt: aiDocumentIndexes.updatedAt,
		})
		.from(driveNodes)
		.leftJoin(aiDocumentIndexes, eq(driveNodes.id, aiDocumentIndexes.nodeId))
		.where(
			and(
				eq(driveNodes.type, "file"),
				isNull(driveNodes.deletedAt),
				input?.nodeIds ? inArray(driveNodes.id, input.nodeIds) : undefined,
			),
		);

	const requestedIds = input?.nodeIds ? new Set(input.nodeIds) : null;
	const items: Record<string, AiNodeIndexStatusItem> = {};
	const issues: AiIndexRecentIssue[] = [];

	let totalEligibleFiles = 0;
	let ready = 0;
	let pending = 0;
	let indexing = 0;
	let failed = 0;
	let skipped = 0;
	let unindexed = 0;
	let staleModel = 0;
	let totalChunks = 0;

	for (const row of rows) {
		const eligible = isAiIndexEligibleNode(row);
		if (eligible) {
			totalEligibleFiles += 1;
		}

		const modelMatched = Boolean(
			row.status === "ready" &&
				row.embeddingDimensions === AI_EMBEDDING_COLUMN_DIMENSIONS &&
				(!currentModel || row.embeddingModel === currentModel),
		);

		if (requestedIds?.has(row.nodeId)) {
			items[row.nodeId] = {
				nodeId: row.nodeId,
				status: row.status ?? "unindexed",
				embeddingModel: row.embeddingModel ?? null,
				embeddingDimensions: row.embeddingDimensions ?? null,
				chunkCount: row.chunkCount ?? 0,
				error: row.error ?? null,
				indexedAt: row.indexedAt ? row.indexedAt.toISOString() : null,
				updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
				currentModelMatched: modelMatched,
			};
		}

		if (!row.status) {
			if (eligible) unindexed += 1;
			continue;
		}

		if (row.status === "pending") {
			pending += 1;
		} else if (row.status === "indexing") {
			indexing += 1;
		} else if (row.status === "failed") {
			failed += 1;
			issues.push({
				nodeId: row.nodeId,
				fileName: row.name,
				status: "failed",
				error: row.error ?? null,
				updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
			});
		} else if (row.status === "skipped") {
			skipped += 1;
			issues.push({
				nodeId: row.nodeId,
				fileName: row.name,
				status: "skipped",
				error: row.error ?? null,
				updatedAt: (row.updatedAt ?? new Date(0)).toISOString(),
			});
		} else if (row.status === "ready") {
			if (modelMatched) {
				ready += 1;
				totalChunks += row.chunkCount ?? 0;
			} else {
				staleModel += 1;
			}
		}
	}

	issues.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

	return {
		summary: {
			enabled: config.enabled,
			embeddingModel: currentModel,
			embeddingDimensions: config.embedding.dimensions,
			totalEligibleFiles,
			ready,
			pending,
			indexing,
			failed,
			skipped,
			unindexed,
			staleModel,
			totalChunks,
			needsRebuild: Boolean(currentModel && staleModel > 0),
		},
		items,
		recentIssues: issues.slice(0, MAX_RECENT_ISSUES),
	};
}

export async function triggerSingleNodeIndex(
	deps: AiIndexerDeps,
	input: { nodeId: string; force?: boolean },
): Promise<AiTriggerNodeIndexResult> {
	const resolved = await readReadyRetrievalConfig(deps);
	const queue = requireIndexQueue(deps);

	const [node] = await deps.db
		.select()
		.from(driveNodes)
		.where(eq(driveNodes.id, input.nodeId))
		.limit(1);
	if (!node || node.deletedAt !== null) {
		throw new AiError(AI_ERROR_CODES.NOT_FOUND, "文件不存在或已进入回收站");
	}
	if (node.type !== "file") {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"仅支持对单个文件触发文档索引",
		);
	}
	if (!isAiIndexEligibleNode(node)) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"当前文件格式暂不支持文档索引",
		);
	}

	await recoverStaleAiIndexingRecords(deps, {
		requeue: false,
		nodeId: node.id,
	});

	const [existing] = await deps.db
		.select()
		.from(aiDocumentIndexes)
		.where(eq(aiDocumentIndexes.nodeId, node.id))
		.limit(1);

	const currentModel = resolved.embedding.model.trim();
	if (!input.force) {
		if (
			existing?.status === "ready" &&
			existing.embeddingModel === currentModel &&
			existing.embeddingDimensions === AI_EMBEDDING_COLUMN_DIMENSIONS &&
			existing.chunkCount > 0
		) {
			return { nodeId: node.id, status: "ready", enqueued: false };
		}
		if (existing?.status === "indexing") {
			return { nodeId: node.id, status: "indexing", enqueued: false };
		}
	}

	await markNodesPendingIndex(deps.db, [node.id], deps.now());
	const { queuedCount, failedCount } = await enqueueNodeIndexJobs(
		deps.db,
		queue,
		[node.id],
		{
			force: Boolean(input.force),
			logPrefix: "[ai-trigger]",
		},
	);

	return {
		nodeId: node.id,
		status: failedCount ? "failed" : "pending",
		enqueued: queuedCount > 0,
	};
}

export async function rebuildWorkspaceIndexes(
	deps: AiIndexerDeps,
	input: { force?: boolean } = {},
): Promise<AiRebuildWorkspaceResult> {
	const resolved = await readReadyRetrievalConfig(deps);
	const queue = requireIndexQueue(deps);

	const recovered = await recoverStaleAiIndexingRecords(deps, {
		requeue: false,
	});

	const rows = await deps.db
		.select({
			id: driveNodes.id,
			name: driveNodes.name,
			type: driveNodes.type,
			extension: driveNodes.extension,
			mimeType: driveNodes.mimeType,
			status: aiDocumentIndexes.status,
			embeddingModel: aiDocumentIndexes.embeddingModel,
			embeddingDimensions: aiDocumentIndexes.embeddingDimensions,
			chunkCount: aiDocumentIndexes.chunkCount,
		})
		.from(driveNodes)
		.leftJoin(aiDocumentIndexes, eq(driveNodes.id, aiDocumentIndexes.nodeId))
		.where(and(eq(driveNodes.type, "file"), isNull(driveNodes.deletedAt)));

	const eligible = rows.filter((row) => isAiIndexEligibleNode(row));
	const currentModel = resolved.embedding.model.trim();
	const force = Boolean(input.force);

	const targetNodeIds: string[] = [];
	let skippedAlreadyReadyCount = 0;
	let skippedInProgressCount = 0;

	for (const row of eligible) {
		if (!force) {
			if (
				row.status === "ready" &&
				row.embeddingModel === currentModel &&
				row.embeddingDimensions === AI_EMBEDDING_COLUMN_DIMENSIONS &&
				(row.chunkCount ?? 0) > 0
			) {
				skippedAlreadyReadyCount += 1;
				continue;
			}
			if (row.status === "indexing") {
				skippedInProgressCount += 1;
				continue;
			}
		}
		targetNodeIds.push(row.id);
	}

	let queuedCount = 0;
	let failedCount = 0;
	if (targetNodeIds.length > 0) {
		await markNodesPendingIndex(deps.db, targetNodeIds, deps.now());
		const receipt = await enqueueNodeIndexJobs(deps.db, queue, targetNodeIds, {
			force,
			logPrefix: "[ai-rebuild]",
		});
		queuedCount = receipt.queuedCount;
		failedCount = receipt.failedCount;
		skippedInProgressCount += receipt.existingCount;
	}

	return {
		queuedCount,
		failedCount,
		skippedAlreadyReadyCount,
		skippedInProgressCount,
		totalEligible: eligible.length,
		recoveredStaleCount: recovered.recoveredNodeIds.length,
	};
}
