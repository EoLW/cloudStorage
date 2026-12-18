import {
	aiDocumentChunks,
	aiDocumentIndexes,
	and,
	type Database,
	eq,
	gte,
	sql,
} from "@cloudstorage/db";

import type { ExtractedChunk } from "./extractors";
import {
	type AiIndexerDeps,
	type DocumentIndexRequest,
	requestDocumentIndex,
} from "./indexer";

// 本地提取的资源上限独立于管理员可调的后台索引上限。
export const LOCAL_DOCUMENT_MAX_MB = 5;
export const LOCAL_DOCUMENT_MAX_BYTES = LOCAL_DOCUMENT_MAX_MB * 1024 * 1024;

export type AiDocumentPageInput = DocumentIndexRequest & {
	offset: number;
	limit: number;
};

type Chunk = Pick<ExtractedChunk, "chunkIndex" | "content" | "locator">;
export type AiChunkPage = {
	chunks: Chunk[];
	nextOffset: number | null;
};

export type AiDocumentPage =
	| AiChunkPage
	| { status: "skipped"; reason: string }
	| { status: "pending" };

// 索引查询已按序号定位，本地提取则从完整的分块数组中按偏移取页。
export function paginateChunks(
	rows: Chunk[],
	limit: number,
	offset = 0,
): AiChunkPage {
	return {
		chunks: rows
			.slice(offset, offset + limit)
			.map(({ content, chunkIndex, locator }) => ({
				content,
				chunkIndex,
				locator,
			})),
		nextOffset: rows[offset + limit]?.chunkIndex ?? null,
	};
}

async function indexedPage(
	db: Database,
	{ nodeId, offset, limit, size }: AiDocumentPageInput,
): Promise<AiDocumentPage | null> {
	const { chunkIndex, content, locator } = aiDocumentChunks;
	// 在同一个快照中读取状态和正文，避免 Worker 替换分块时读到不同版本。
	const rows = await db
		.select({
			status: aiDocumentIndexes.status,
			skipReason: aiDocumentIndexes.skipReason,
			error: aiDocumentIndexes.error,
			chunk: { chunkIndex, content, locator },
			// 续读到了末尾与没有任何分块的处理不同。
			hasChunks: sql<boolean>`exists (select 1 from ${aiDocumentChunks} where ${aiDocumentChunks.nodeId}=${aiDocumentIndexes.nodeId})`,
		})
		.from(aiDocumentIndexes)
		.leftJoin(
			aiDocumentChunks,
			and(
				eq(aiDocumentChunks.nodeId, aiDocumentIndexes.nodeId),
				eq(aiDocumentIndexes.status, "ready"),
				gte(chunkIndex, offset),
			),
		)
		.where(eq(aiDocumentIndexes.nodeId, nodeId))
		.orderBy(chunkIndex)
		.limit(limit + 1);
	const index = rows[0];
	if (index?.status === "ready" && index.hasChunks) {
		return paginateChunks(
			rows.flatMap((row) => (row.chunk ? [row.chunk] : [])),
			limit,
		);
	}
	if (index?.status === "skipped") {
		// 仅后台大小限制允许回退。旧记录缺少原因时保持跳过，避免重复解析扫描件。
		if (
			index.skipReason === "size_exceeded" &&
			size <= LOCAL_DOCUMENT_MAX_BYTES
		)
			return null;
		return { status: "skipped", reason: index.error ?? "文档已跳过索引" };
	}
	return null;
}

export async function readDocumentPage(
	deps: AiIndexerDeps,
	input: AiDocumentPageInput,
): Promise<AiDocumentPage | null> {
	const page = await indexedPage(deps.db, input);
	if (page || input.size <= LOCAL_DOCUMENT_MAX_BYTES) return page;
	const claimed = await requestDocumentIndex(deps, input);
	// 未取得任务时，Worker 可能刚完成索引或判定跳过。
	if (!claimed)
		return (await indexedPage(deps.db, input)) ?? { status: "pending" };
	return { status: "pending" };
}
