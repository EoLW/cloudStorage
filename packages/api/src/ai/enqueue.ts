import {
	aiDocumentIndexes,
	and,
	type Database,
	driveNodes,
	eq,
	inArray,
	isNull,
} from "@cloudstorage/db";

import type { QueuePort } from "../context";
import { readAiConfigStored } from "./config";
import { isAiIndexEligibleNode } from "./extractors";

export type AiIndexableNodeCandidate = {
	id: string;
	type?: string | null;
	name: string;
	extension?: string | null;
	mimeType?: string | null;
};

export async function markNodesPendingIndex(
	db: Database,
	nodeIds: string[],
	timestamp: Date,
): Promise<void> {
	const uniqueIds = [...new Set(nodeIds.filter(Boolean))];
	if (uniqueIds.length === 0) return;

	await db
		.insert(aiDocumentIndexes)
		.values(
			uniqueIds.map((nodeId) => ({
				nodeId,
				status: "pending" as const,
				error: null,
				createdAt: timestamp,
				updatedAt: timestamp,
			})),
		)
		.onConflictDoUpdate({
			target: aiDocumentIndexes.nodeId,
			set: {
				status: "pending",
				error: null,
				updatedAt: timestamp,
			},
		});
}

export async function enqueueNodeIndexJobs(
	queue: Pick<QueuePort, "enqueue">,
	nodeIds: string[],
	options?: { force?: boolean; logPrefix?: string },
): Promise<number> {
	const jobName = options?.force ? "ai.reindex" : "ai.index";
	const logPrefix = options?.logPrefix ?? "[ai]";
	let queuedCount = 0;

	for (const nodeId of nodeIds) {
		try {
			const payload = options?.force ? { nodeId, force: true } : { nodeId };
			await queue.enqueue(jobName, payload);
			queuedCount += 1;
		} catch (error) {
			console.error(
				`${logPrefix} AI 文档索引任务入队失败（nodeId=${nodeId}）`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	return queuedCount;
}

/**
 * 提交或复制文件后按需异步入队 AI 文档索引。
 * 任何读配置、写状态或入队异常只记日志，绝不影响主事务提交。
 */
export async function enqueueAiIndexForNodes(
	db: Database,
	queue: Pick<QueuePort, "enqueue">,
	nodes: AiIndexableNodeCandidate[],
	now: () => Date,
): Promise<void> {
	const eligibleIds = nodes
		.filter((node) => isAiIndexEligibleNode(node))
		.map((node) => node.id);
	if (eligibleIds.length === 0) return;

	try {
		const config = await readAiConfigStored(db);
		if (!config?.enabled || !config.embedding.model.trim()) return;

		await markNodesPendingIndex(db, eligibleIds, now());
		await enqueueNodeIndexJobs(queue, eligibleIds, {
			logPrefix: "[file-space]",
		});
	} catch (error) {
		console.error(
			"[file-space] AI 文档索引入队失败",
			error instanceof Error ? error.message : String(error),
		);
	}
}

/**
 * 从回收站恢复节点后，仅对缺少当前模型有效就绪索引的合格文档补入队列。
 */
export async function enqueueAiIndexForRestoredNodes(
	db: Database,
	queue: Pick<QueuePort, "enqueue">,
	nodeIds: string[],
	now: () => Date,
): Promise<void> {
	const uniqueIds = [...new Set(nodeIds.filter(Boolean))];
	if (uniqueIds.length === 0) return;

	try {
		const config = await readAiConfigStored(db);
		const currentModel = config?.embedding.model.trim() ?? "";
		const currentDimensions = config?.embedding.dimensions ?? 0;
		if (!config?.enabled || !currentModel) return;

		const restoredFiles = await db
			.select({
				id: driveNodes.id,
				type: driveNodes.type,
				name: driveNodes.name,
				extension: driveNodes.extension,
				mimeType: driveNodes.mimeType,
			})
			.from(driveNodes)
			.where(
				and(
					inArray(driveNodes.id, uniqueIds),
					eq(driveNodes.type, "file"),
					isNull(driveNodes.deletedAt),
				),
			);

		const eligibleFiles = restoredFiles.filter((node) =>
			isAiIndexEligibleNode(node),
		);
		if (eligibleFiles.length === 0) return;

		const eligibleIds = eligibleFiles.map((node) => node.id);
		const existingIndexes = await db
			.select()
			.from(aiDocumentIndexes)
			.where(inArray(aiDocumentIndexes.nodeId, eligibleIds));
		const byNodeId = new Map(existingIndexes.map((row) => [row.nodeId, row]));

		const missingOrStaleIds: string[] = [];
		for (const nodeId of eligibleIds) {
			const existing = byNodeId.get(nodeId);
			const validCurrentIndex =
				existing?.status === "ready" &&
				existing.embeddingModel === currentModel &&
				existing.embeddingDimensions === currentDimensions &&
				existing.chunkCount > 0;
			if (!validCurrentIndex) {
				missingOrStaleIds.push(nodeId);
			}
		}

		if (missingOrStaleIds.length === 0) return;

		await markNodesPendingIndex(db, missingOrStaleIds, now());
		await enqueueNodeIndexJobs(queue, missingOrStaleIds, {
			logPrefix: "[file-space]",
		});
	} catch (error) {
		console.error(
			"[file-space] 恢复节点 AI 文档索引入队失败",
			error instanceof Error ? error.message : String(error),
		);
	}
}
