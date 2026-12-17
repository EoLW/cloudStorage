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
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";

import type { QueuePort, StorageService } from "../context";
import { createObjectModule, isObjectError } from "../objects";
import type { OpenAiCompatibleClient } from "./client";
import { readAiConfigStored, resolveAiConfig } from "./config";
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
	AiConfigResolved,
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

function assertAiReadyForIndexing(
	deps: AiIndexerDeps,
	resolved: AiConfigResolved,
): void {
	if (!resolved.enabled) {
		throw new AiError(AI_ERROR_CODES.AI_DISABLED, "AI 文档问答功能尚未启用");
	}
	if (!resolved.embedding.baseUrl.trim() || !resolved.embedding.model.trim()) {
		throw new AiError(
			AI_ERROR_CODES.AI_NOT_CONFIGURED,
			"请先完成向量化模型配置后再执行索引",
		);
	}
	if (resolved.embedding.dimensions !== AI_EMBEDDING_COLUMN_DIMENSIONS) {
		throw new AiError(
			AI_ERROR_CODES.AI_DIMENSION_MISMATCH,
			`向量维度配置（${resolved.embedding.dimensions}）与数据库向量列（${AI_EMBEDDING_COLUMN_DIMENSIONS}）不一致`,
		);
	}
	if (!deps.queue) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"后台任务队列不可用，无法提交索引任务",
		);
	}
}

export async function recoverStaleAiIndexingRecords(
	deps: Pick<AiIndexerDeps, "db" | "queue" | "now">,
	options?: { requeue?: boolean; nodeId?: string },
): Promise<AiRecoverStaleIndexingResult> {
	const currentTime = deps.now();
	const cutoff = new Date(currentTime.getTime() - AI_STALE_INDEXING_TIMEOUT_MS);

	const conditions = [
		eq(aiDocumentIndexes.status, "indexing"),
		lt(aiDocumentIndexes.updatedAt, cutoff),
	];
	if (options?.nodeId) {
		conditions.push(eq(aiDocumentIndexes.nodeId, options.nodeId));
	}

	const staleRows = await deps.db
		.select({ nodeId: aiDocumentIndexes.nodeId })
		.from(aiDocumentIndexes)
		.where(and(...conditions));

	if (staleRows.length === 0) {
		return { recoveredNodeIds: [] };
	}

	const staleIds = staleRows.map((row) => row.nodeId);
	await deps.db
		.update(aiDocumentIndexes)
		.set({
			status: "pending",
			error: "索引任务执行超时，已自动回收等待重试",
			updatedAt: currentTime,
		})
		.where(
			and(
				inArray(aiDocumentIndexes.nodeId, staleIds),
				eq(aiDocumentIndexes.status, "indexing"),
				lt(aiDocumentIndexes.updatedAt, cutoff),
			),
		);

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

	if (options?.requeue !== false && deps.queue && recoveredNodeIds.length > 0) {
		const config = await readAiConfigStored(deps.db);
		if (config?.enabled && config.embedding.model.trim()) {
			await enqueueNodeIndexJobs(deps.db, deps.queue, recoveredNodeIds, {
				logPrefix: "[ai-recovery]",
			});
		}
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

	const stored = await readAiConfigStored(deps.db);
	const resolved = resolveAiConfig(stored, deps.encryptionKey);
	const embeddingModel = resolved.embedding.model.trim();
	const embeddingBaseUrl = resolved.embedding.baseUrl.trim();

	// 止损 1：AI 未启用或未完成向量模型配置时静默退出，绝不外发正文
	if (
		!resolved.enabled ||
		!embeddingBaseUrl ||
		!embeddingModel ||
		resolved.embedding.dimensions !== AI_EMBEDDING_COLUMN_DIMENSIONS
	) {
		return { status: "aborted", reason: "ai_disabled" };
	}

	// 止损 2：目标节点不存在、已进入回收站或非文件节点时静默退出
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
	deps: Pick<AiIndexerDeps, "db" | "encryptionKey">,
	input?: { nodeIds?: string[] },
): Promise<AiIndexStatusOverview> {
	const stored = await readAiConfigStored(deps.db);
	const resolved = resolveAiConfig(stored, deps.encryptionKey);
	const currentModel = resolved.embedding.model.trim();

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
			enabled: resolved.enabled,
			embeddingModel: currentModel,
			embeddingDimensions: resolved.embedding.dimensions,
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
	const stored = await readAiConfigStored(deps.db);
	const resolved = resolveAiConfig(stored, deps.encryptionKey);
	assertAiReadyForIndexing(deps, resolved);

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

	const queue = deps.queue;
	if (!queue) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"后台任务队列不可用，无法提交索引任务",
		);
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
	const stored = await readAiConfigStored(deps.db);
	const resolved = resolveAiConfig(stored, deps.encryptionKey);
	assertAiReadyForIndexing(deps, resolved);

	const queue = deps.queue;
	if (!queue) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"后台任务队列不可用，无法提交索引任务",
		);
	}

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
