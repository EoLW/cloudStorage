import { addAbortSignal } from "node:stream";
import {
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	aiDocumentChunks,
	aiDocumentIndexes,
	and,
	type Database,
	type DriveNodeRow,
	eq,
	gte,
	inArray,
	lt,
	or,
	sql,
} from "@cloudstorage/db";
import { readAiConfigStored } from "../ai/config";
import { enqueueNodeIndexJobs } from "../ai/enqueue";
import {
	AI_DEFAULT_CHUNK_OVERLAP,
	classifyAiDocumentKind,
	type ExtractedChunk,
	extractDocument,
} from "../ai/extractors";
import { AI_STALE_INDEXING_TIMEOUT_MS } from "../ai/indexer";
import { createObjectModule } from "../objects";
import type { McpToolContext } from "./handler";

type Page = {
	offset: number;
	limit?: number;
	unit?: "character" | "line" | "chunk";
};

async function openStream({ context, signal }: McpToolContext, nodeId: string) {
	signal.throwIfAborted();
	try {
		const { object } = await createObjectModule(context).readObject(nodeId);
		return addAbortSignal(signal, object.stream);
	} catch {
		throw new Error("文件对象读取失败");
	}
}

async function* decode(tools: McpToolContext, nodeId: string) {
	const stream = await openStream(tools, nodeId);
	const decoder = new TextDecoder("utf-8", { fatal: true });
	try {
		for await (const chunk of stream)
			yield decoder.decode(chunk, { stream: true });
		yield decoder.decode();
	} catch (error) {
		tools.signal.throwIfAborted();
		throw new Error(
			error instanceof TypeError
				? "文件不是有效的 UTF-8 文本"
				: "文件对象读取失败",
		);
	}
}

export async function readText(
	tools: McpToolContext,
	node: DriveNodeRow,
	page: Page,
) {
	const kind = classifyAiDocumentKind(node);
	if (kind === "pdf" || kind === "docx") return readDocument(tools, node, page);
	if (kind !== "text" && kind !== "markdown")
		throw new Error("不支持该文件格式");
	if (page.unit === "chunk") throw new Error("文本请按行或字符读取");
	const {
		offset,
		unit = "character",
		limit = unit === "line" ? 100 : 4000,
	} = page;
	if (node.size === 0) return { text: "", unit, nextOffset: null };
	let position = 0;
	let text = "";
	let previousCR = false;
	for await (const chunk of decode(tools, node.id)) {
		for (const char of chunk) {
			// CRLF 跨流块时也算一个换行，返回原始换行符。
			const continuation = previousCR && char === "\n";
			if (!continuation && position >= offset + limit)
				return { text, unit, nextOffset: position };
			if (char === "\0") throw new Error("文件包含空字节，无法按文本读取");
			const charPosition = continuation ? position - 1 : position;
			if (charPosition >= offset) text += char;
			if (text.length > 65536)
				throw new Error("本页过长，请减少行数或按字符读取");
			if (
				!continuation &&
				(unit === "character" || char === "\n" || char === "\r")
			)
				position++;
			previousCR = unit === "line" && char === "\r";
		}
	}
	return { text, unit, nextOffset: null };
}

type Chunk = Pick<ExtractedChunk, "chunkIndex" | "content" | "locator">;
function chunkPage(source: "index" | "local", rows: Chunk[], limit: number) {
	return {
		source,
		unit: "chunk",
		chunks: rows.slice(0, limit),
		nextOffset: rows[limit]?.chunkIndex ?? null,
		overlapHint: `相邻分块可能重叠（默认 ${AI_DEFAULT_CHUNK_OVERLAP} 字符），请保留分块边界。`,
	};
}

async function indexedPage(
	db: Database,
	id: string,
	offset: number,
	limit: number,
) {
	const { chunkIndex, content, locator, nodeId } = aiDocumentChunks;
	// 在同一个快照中读取状态和正文，避免 Worker 替换分块时读到不同版本。
	const rows = await db
		.select({
			status: aiDocumentIndexes.status,
			error: aiDocumentIndexes.error,
			chunk: { chunkIndex, content, locator },
			// 续读到了末尾与没有任何分块的处理不同。
			hasChunks: sql<boolean>`exists (select 1 from ${aiDocumentChunks} where ${aiDocumentChunks.nodeId}=${aiDocumentIndexes.nodeId})`,
		})
		.from(aiDocumentIndexes)
		.leftJoin(
			aiDocumentChunks,
			and(
				eq(nodeId, aiDocumentIndexes.nodeId),
				eq(aiDocumentIndexes.status, "ready"),
				gte(chunkIndex, offset),
			),
		)
		.where(eq(aiDocumentIndexes.nodeId, id))
		.orderBy(chunkIndex)
		.limit(limit + 1);
	const index = rows[0];
	if (index?.status === "ready" && index.hasChunks) {
		return chunkPage(
			"index",
			rows.flatMap((row) => (row.chunk ? [row.chunk] : [])),
			limit,
		);
	}
	if (index?.status === "skipped")
		return { status: "skipped", reason: index.error ?? "文档已跳过索引" };
	return null;
}

async function readDocument(
	tools: McpToolContext,
	node: DriveNodeRow,
	{ offset, unit, limit = 8 }: Page,
) {
	if (unit && unit !== "chunk") throw new Error("PDF 和 DOCX 请按分块读取");
	if (limit > 50) throw new Error("每次最多读取 50 个分块");
	const cached = () => indexedPage(tools.context.db, node.id, offset, limit);
	const page = await cached();
	if (page) return page;
	if (node.size > LOCAL_MB * MB)
		return (await requestIndex(tools, node)) ?? (await cached()) ?? pending;
	return withExtractionPermit(async () => {
		tools.signal.throwIfAborted();
		// 排队期间文件可能已被移动、删除或完成索引。
		const current = await tools.sandbox.resolveId(node.id);
		return (await cached()) ?? extractLocal(tools, current.node, offset, limit);
	});
}

// 每次 MCP 请求都会重建 server，许可必须在 API 进程内共享。
let extractionTail = Promise.resolve();
async function withExtractionPermit<T>(extract: () => Promise<T>) {
	const previous = extractionTail;
	const { promise, resolve } = Promise.withResolvers<void>();
	extractionTail = promise;
	await previous;
	try {
		return await extract();
	} finally {
		resolve();
	}
}

const MB = 1024 * 1024;
const LOCAL_MB = 5;
async function extractLocal(
	tools: McpToolContext,
	node: DriveNodeRow,
	offset: number,
	limit: number,
) {
	const stream = await openStream(tools, node.id);
	const buffers: Buffer[] = [];
	let size = 0;
	for await (const part of stream) {
		size += part.length;
		if (size > LOCAL_MB * MB) throw new Error("超过本地提取上限");
		buffers.push(part);
	}
	tools.signal.throwIfAborted();
	const extraction = await extractDocument({
		nodeName: node.name,
		extension: node.extension,
		mimeType: node.mimeType,
		buffer: Buffer.concat(buffers, size),
		maxFileSizeMb: LOCAL_MB,
	});
	tools.signal.throwIfAborted();
	if (extraction.status === "failed") throw new Error(extraction.reason);
	if (extraction.status === "skipped")
		return { status: "skipped", reason: extraction.reason };
	const rows = extraction.chunks
		.slice(offset, offset + limit + 1)
		.map(({ content, chunkIndex, locator }) => ({
			content,
			chunkIndex,
			locator,
		}));
	return chunkPage("local", rows, limit);
}

const pending = {
	status: "pending",
	message: "后台正在处理文档索引，请稍后重试",
};
async function requestIndex(tools: McpToolContext, node: DriveNodeRow) {
	const { db } = tools.context;
	const config = await readAiConfigStored(db);
	if (!config?.enabled) throw new Error("文件超过本地提取上限，AI 未启用");
	const { embedding, retrieval } = config;
	if (!embedding.model.trim() || !embedding.baseUrl.trim())
		throw new Error("向量化模型尚未配置");
	if (embedding.dimensions !== AI_EMBEDDING_COLUMN_DIMENSIONS)
		throw new Error("向量化模型维度与数据库不符");
	if (node.size > retrieval.maxFileSizeMb * MB)
		throw new Error(`文件超过后台索引上限 ${retrieval.maxFileSizeMb} MB`);
	await tools.sandbox.resolveId(node.id);
	tools.signal.throwIfAborted();
	const now = tools.context.now();
	const { nodeId, status, updatedAt } = aiDocumentIndexes;
	// 只有将状态改为 pending 的请求才入队，避免覆盖并发产生的 skipped 或就绪分块。
	const [claimed] = await db
		.insert(aiDocumentIndexes)
		.values({ nodeId: node.id, status: "pending", updatedAt: now })
		.onConflictDoUpdate({
			target: nodeId,
			set: { status: "pending", updatedAt: now, error: null },
			setWhere: or(
				eq(status, "failed"),
				and(
					eq(status, "ready"),
					sql`not exists (select 1 from ${aiDocumentChunks} where ${aiDocumentChunks.nodeId}=${node.id})`,
				),
				and(
					inArray(status, ["pending", "indexing"]),
					lt(updatedAt, new Date(now.getTime() - AI_STALE_INDEXING_TIMEOUT_MS)),
				),
			),
		})
		.returning({ nodeId });
	if (!claimed) return null;
	const { failedCount } = await enqueueNodeIndexJobs(
		db,
		tools.context.queue,
		[node.id],
		{ logPrefix: "[mcp]" },
	);
	if (failedCount) throw new Error("后台索引任务入队失败，请重试");
	return pending;
}
