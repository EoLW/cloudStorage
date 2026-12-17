import { addAbortSignal } from "node:stream";
import type { Database, DriveNodeRow } from "@cloudstorage/db";
import {
	AI_DEFAULT_CHUNK_OVERLAP,
	type AiChunkPage,
	classifyAiDocumentKind,
	createAiModule,
	extractDocument,
	paginateChunks,
} from "../ai";
import { createObjectModule } from "../objects";
import type { McpToolContext } from "./handler";
import { McpToolError } from "./tool-result";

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
		throw new McpToolError("文件对象读取失败");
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
		throw new McpToolError(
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
		throw new McpToolError("不支持该文件格式");
	if (page.unit === "chunk") throw new McpToolError("文本请按行或字符读取");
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
			if (char === "\0")
				throw new McpToolError("文件包含空字节，无法按文本读取");
			const charPosition = continuation ? position - 1 : position;
			if (charPosition >= offset) text += char;
			if (text.length > 65536)
				throw new McpToolError("本页过长，请减少行数或按字符读取");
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

function chunkPage(source: "index" | "local", page: AiChunkPage) {
	return {
		source,
		unit: "chunk",
		...page,
		overlapHint: `相邻分块可能重叠（默认 ${AI_DEFAULT_CHUNK_OVERLAP} 字符），请保留分块边界。`,
	};
}

async function readDocument(
	tools: McpToolContext,
	node: DriveNodeRow,
	{ offset, unit, limit = 8 }: Page,
) {
	if (unit && unit !== "chunk")
		throw new McpToolError("PDF 和 DOCX 请按分块读取");
	if (limit > 50) throw new McpToolError("每次最多读取 50 个分块");
	const { context, sandbox, signal } = tools;
	const ai = createAiModule({
		db: context.db,
		encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
		queue: context.queue,
		now: context.now,
	});
	const input = { nodeId: node.id, offset, limit };
	const indexIfMissing =
		node.size > LOCAL_MB * MB
			? {
					size: node.size,
					async checkAccess(tx: Pick<Database, "select">) {
						await sandbox.lockNode(tx, node.id);
						signal.throwIfAborted();
					},
				}
			: undefined;
	const page = await ai.readDocumentPage({ ...input, indexIfMissing });
	if (page) {
		if ("chunks" in page) return chunkPage("index", page);
		if (page.status === "pending")
			return { ...page, message: "后台正在处理文档索引，请稍后重试" };
		return page;
	}
	return withExtractionPermit(async () => {
		tools.signal.throwIfAborted();
		// 排队期间文件可能已被移动、删除或完成索引。
		const current = await sandbox.resolveId(node.id);
		const cached = await ai.readDocumentPage(input);
		if (cached) return "chunks" in cached ? chunkPage("index", cached) : cached;
		return extractLocal(tools, current.node, offset, limit);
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
		if (size > LOCAL_MB * MB) throw new McpToolError("超过本地提取上限");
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
	if (extraction.status === "failed") throw new McpToolError(extraction.reason);
	if (extraction.status === "skipped")
		return { status: "skipped", reason: extraction.reason };
	return chunkPage("local", paginateChunks(extraction.chunks, limit, offset));
}
