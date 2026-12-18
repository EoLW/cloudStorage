import { rm } from "node:fs/promises";
import type { AiChunkLocator, AiDocumentSkipReason } from "@cloudstorage/db";
import mammoth from "mammoth";
import { extractText } from "unpdf";

import { extensionOf } from "../lib/names";

export const AI_DEFAULT_CHUNK_SIZE = 600;
export const AI_DEFAULT_CHUNK_OVERLAP = 80;
export const AI_DEFAULT_MAX_FILE_SIZE_MB = 20;
const AI_MAX_EXCERPT_LENGTH = 160;

export type AiDocumentKind = "markdown" | "text" | "pdf" | "docx";

export type ExtractedChunk = {
	chunkIndex: number;
	content: string;
	tokenCount: number;
	locator: AiChunkLocator;
};

export type DocumentExtractorContext = {
	nodeName: string;
	mimeType: string | null;
	extension: string | null;
	buffer: Buffer;
	maxFileSizeBytes: number;
	chunkSize: number;
	chunkOverlap: number;
	registerTempFile: (path: string) => void;
};

export type DocumentExtractionIssue =
	| { status: "skipped"; skipReason: AiDocumentSkipReason; reason: string }
	| { status: "failed"; reason: string };

export type DocumentExtractionResult =
	| {
			status: "ok";
			kind: AiDocumentKind;
			chunks: ExtractedChunk[];
	  }
	| (DocumentExtractionIssue & { kind: AiDocumentKind | null });

export type DocumentExtractor = (
	ctx: DocumentExtractorContext,
) => Promise<DocumentExtractionResult> | DocumentExtractionResult;

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown"]);

const TEXT_EXTENSIONS = new Set([
	"txt",
	"log",
	"csv",
	"tsv",
	"json",
	"yaml",
	"yml",
	"xml",
	"ini",
	"env",
	"js",
	"jsx",
	"ts",
	"tsx",
	"mjs",
	"cjs",
	"css",
	"scss",
	"less",
	"html",
	"htm",
	"vue",
	"svelte",
	"py",
	"rb",
	"go",
	"rs",
	"java",
	"kt",
	"c",
	"h",
	"cpp",
	"cs",
	"php",
	"sh",
	"bash",
	"zsh",
	"ps1",
	"sql",
	"toml",
	"dockerfile",
]);

const TEXT_MIME_TYPES = new Set([
	"application/json",
	"application/yaml",
	"application/x-yaml",
	"application/xml",
	"application/javascript",
	"text/javascript",
]);

const DOCX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document";

const CJK_REGEX = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

export function classifyAiDocumentKind(node: {
	type?: string | null;
	name: string;
	extension?: string | null;
	mimeType?: string | null;
}): AiDocumentKind | null {
	if (node.type && node.type !== "file") return null;
	const ext = (node.extension ?? extensionOf(node.name) ?? "").toLowerCase();
	const mime = (node.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

	if (MARKDOWN_EXTENSIONS.has(ext) || mime === "text/markdown") {
		return "markdown";
	}
	if (ext === "pdf" || mime === "application/pdf") {
		return "pdf";
	}
	if (ext === "docx" || mime === DOCX_MIME_TYPE) {
		return "docx";
	}
	if (
		TEXT_EXTENSIONS.has(ext) ||
		node.name.trim().toLowerCase() === "dockerfile" ||
		mime.startsWith("text/") ||
		TEXT_MIME_TYPES.has(mime)
	) {
		return "text";
	}
	return null;
}

export function estimateTokenCount(text: string): number {
	const cjkMatches = text.match(CJK_REGEX);
	const cjkCount = cjkMatches ? cjkMatches.length : 0;
	const restCount = Math.max(0, text.length - cjkCount);
	return Math.max(1, Math.ceil(cjkCount * 1.2 + restCount * 0.25));
}

export function buildExcerpt(
	text: string,
	maxLength = AI_MAX_EXCERPT_LENGTH,
): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

type TextSpan = {
	start: number;
	end: number;
};

function trimSpan(
	fullText: string,
	start: number,
	end: number,
): TextSpan | null {
	let left = start;
	let right = end;
	while (left < right && /\s/.test(fullText[left] ?? "")) {
		left += 1;
	}
	while (right > left && /\s/.test(fullText[right - 1] ?? "")) {
		right -= 1;
	}
	if (left >= right) return null;
	return { start: left, end: right };
}

function buildLineStartOffsets(text: string): number[] {
	const offsets = [0];
	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === "\n") {
			offsets.push(i + 1);
		}
	}
	return offsets;
}

function offsetToLineNumber(lineOffsets: number[], offset: number): number {
	let low = 0;
	let high = lineOffsets.length - 1;
	while (low <= high) {
		const mid = (low + high) >> 1;
		const lineStart = lineOffsets[mid] ?? 0;
		if (lineStart <= offset) {
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	return Math.max(1, high + 1);
}

function splitByGapRegex(
	fullText: string,
	start: number,
	end: number,
	pattern: RegExp,
): TextSpan[] {
	const slice = fullText.slice(start, end);
	const regex = new RegExp(pattern.source, "g");
	const pieces: TextSpan[] = [];
	let cursor = 0;

	for (const match of slice.matchAll(regex)) {
		const matchIndex = match.index ?? 0;
		const trimmed = trimSpan(fullText, start + cursor, start + matchIndex);
		if (trimmed) pieces.push(trimmed);
		cursor = matchIndex + match[0].length;
	}

	const tail = trimSpan(fullText, start + cursor, end);
	if (tail) pieces.push(tail);
	return pieces;
}

function splitBySentenceEndRegex(
	fullText: string,
	start: number,
	end: number,
): TextSpan[] {
	const slice = fullText.slice(start, end);
	const regex = /[。！？；.!?;](?:\s+|$)|[。！？；]/g;
	const pieces: TextSpan[] = [];
	let cursor = 0;

	for (const match of slice.matchAll(regex)) {
		const matchEnd = (match.index ?? 0) + match[0].length;
		const trimmed = trimSpan(fullText, start + cursor, start + matchEnd);
		if (trimmed) pieces.push(trimmed);
		cursor = matchEnd;
	}

	const tail = trimSpan(fullText, start + cursor, end);
	if (tail) pieces.push(tail);
	return pieces;
}

function splitIntoAtomicPieces(
	fullText: string,
	start: number,
	end: number,
	chunkSize: number,
	chunkOverlap: number,
	level = 0,
): TextSpan[] {
	const trimmed = trimSpan(fullText, start, end);
	if (!trimmed) return [];
	if (trimmed.end - trimmed.start <= chunkSize) {
		return [trimmed];
	}

	let subPieces: TextSpan[] = [];
	if (level === 0) {
		subPieces = splitByGapRegex(fullText, trimmed.start, trimmed.end, /\n{2,}/);
	} else if (level === 1) {
		subPieces = splitByGapRegex(fullText, trimmed.start, trimmed.end, /\n/);
	} else if (level === 2) {
		subPieces = splitBySentenceEndRegex(fullText, trimmed.start, trimmed.end);
	} else if (level === 3) {
		subPieces = splitByGapRegex(fullText, trimmed.start, trimmed.end, /\s+/);
	}

	if (level < 4) {
		if (subPieces.length <= 1) {
			return splitIntoAtomicPieces(
				fullText,
				trimmed.start,
				trimmed.end,
				chunkSize,
				chunkOverlap,
				level + 1,
			);
		}
		const result: TextSpan[] = [];
		for (const piece of subPieces) {
			if (piece.end - piece.start <= chunkSize) {
				result.push(piece);
			} else {
				result.push(
					...splitIntoAtomicPieces(
						fullText,
						piece.start,
						piece.end,
						chunkSize,
						chunkOverlap,
						level + 1,
					),
				);
			}
		}
		return result;
	}

	// 兜底：无自然分隔符的超长连续文本按固定窗口切分并保留重叠
	const step = Math.max(1, chunkSize - Math.min(chunkOverlap, chunkSize - 1));
	const windows: TextSpan[] = [];
	for (let pos = trimmed.start; pos < trimmed.end; pos += step) {
		const winEnd = Math.min(trimmed.end, pos + chunkSize);
		const win = trimSpan(fullText, pos, winEnd);
		if (win) windows.push(win);
		if (winEnd >= trimmed.end) break;
	}
	return windows;
}

function packAtomicPiecesWithOverlap(
	fullText: string,
	pieces: TextSpan[],
	chunkSize: number,
	chunkOverlap: number,
): TextSpan[] {
	if (pieces.length === 0) return [];
	const chunks: TextSpan[] = [];
	let currentPieces = [...pieces];
	let idx = 0;

	while (idx < currentPieces.length) {
		const first = currentPieces[idx];
		if (!first) break;

		let endIdx = idx;
		while (endIdx + 1 < currentPieces.length) {
			const next = currentPieces[endIdx + 1];
			if (!next || next.end - first.start > chunkSize) break;
			endIdx += 1;
		}

		const last = currentPieces[endIdx] ?? first;
		const chunkSpan = trimSpan(fullText, first.start, last.end);
		if (chunkSpan) {
			chunks.push(chunkSpan);
		}

		if (endIdx >= currentPieces.length - 1) {
			break;
		}

		const nextPiece = currentPieces[endIdx + 1];
		if (!nextPiece || chunkOverlap <= 0) {
			idx = endIdx + 1;
			continue;
		}

		const nextLength = nextPiece.end - nextPiece.start;
		const maxOverlapBudget = Math.min(
			chunkOverlap,
			Math.max(0, chunkSize - nextLength - 1),
		);
		if (maxOverlapBudget < 16) {
			idx = endIdx + 1;
			continue;
		}

		let chosenBoundaryIdx: number | null = null;
		for (let candidate = endIdx; candidate > idx; candidate -= 1) {
			const candidateStart = currentPieces[candidate]?.start ?? last.end;
			const overlapSize = last.end - candidateStart;
			if (
				overlapSize >= Math.min(20, maxOverlapBudget) &&
				overlapSize <= maxOverlapBudget * 1.5 &&
				nextPiece.end - candidateStart <= chunkSize
			) {
				chosenBoundaryIdx = candidate;
			}
		}

		if (chosenBoundaryIdx !== null) {
			idx = chosenBoundaryIdx;
			continue;
		}

		const overlapStart = Math.max(first.start + 1, last.end - maxOverlapBudget);
		const trimmedOverlap = trimSpan(fullText, overlapStart, last.end);
		if (
			trimmedOverlap &&
			trimmedOverlap.start > first.start &&
			nextPiece.end - trimmedOverlap.start <= chunkSize
		) {
			currentPieces = [
				...currentPieces.slice(0, endIdx),
				trimmedOverlap,
				...currentPieces.slice(endIdx + 1),
			];
			idx = endIdx;
		} else {
			idx = endIdx + 1;
		}
	}

	return chunks;
}

function splitSpanStructured(
	fullText: string,
	start: number,
	end: number,
	chunkSize: number,
	chunkOverlap: number,
): TextSpan[] {
	const pieces = splitIntoAtomicPieces(
		fullText,
		start,
		end,
		chunkSize,
		chunkOverlap,
		0,
	);
	return packAtomicPiecesWithOverlap(fullText, pieces, chunkSize, chunkOverlap);
}

type DecodedTextResult =
	| { status: "ok"; text: string }
	| DocumentExtractionIssue;

function decodeUtf8DocumentText(buffer: Buffer): DecodedTextResult {
	if (buffer.includes(0)) {
		return {
			status: "failed",
			reason: "文件内容包含非法空字节，无法按文本解析",
		};
	}

	let rawText: string;
	try {
		rawText = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
	} catch {
		return {
			status: "failed",
			reason: "文件不是有效的 UTF-8 文本编码，无法解析",
		};
	}

	const withoutBom = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
	const normalized = withoutBom.replace(/\r\n?/g, "\n");
	if (!normalized.trim()) {
		return {
			status: "skipped",
			skipReason: "empty_content",
			reason: "文档正文为空，已跳过索引",
		};
	}
	return { status: "ok", text: normalized };
}

function extractTextDocument(
	ctx: DocumentExtractorContext,
): DocumentExtractionResult {
	const decoded = decodeUtf8DocumentText(ctx.buffer);
	if (decoded.status !== "ok") return { ...decoded, kind: "text" };

	const fullText = decoded.text;
	const lineOffsets = buildLineStartOffsets(fullText);
	const spans = splitSpanStructured(
		fullText,
		0,
		fullText.length,
		ctx.chunkSize,
		ctx.chunkOverlap,
	);

	if (spans.length === 0) {
		return {
			status: "skipped",
			skipReason: "empty_content",
			kind: "text",
			reason: "文档正文为空，已跳过索引",
		};
	}

	const chunks: ExtractedChunk[] = spans.map((span, chunkIndex) => {
		const content = fullText.slice(span.start, span.end).trim();
		const lineStart = offsetToLineNumber(lineOffsets, span.start);
		const lineEnd = offsetToLineNumber(
			lineOffsets,
			Math.max(span.start, span.end - 1),
		);
		return {
			chunkIndex,
			content,
			tokenCount: estimateTokenCount(content),
			locator: {
				kind: "text",
				lineStart,
				lineEnd,
				excerpt: buildExcerpt(content),
			},
		};
	});

	return {
		status: "ok",
		kind: "text",
		chunks,
	};
}

type MarkdownSection = {
	headingPath: string[];
	start: number;
	end: number;
	hasBody: boolean;
};

function parseFenceDelimiter(
	line: string,
): { marker: "`" | "~"; len: number } | null {
	const match = line.match(/^\s*(`{3,}|~{3,})/);
	const delimiter = match?.[1];
	if (!delimiter) return null;
	return {
		marker: delimiter[0] === "~" ? "~" : "`",
		len: delimiter.length,
	};
}

function parseAtxHeading(
	line: string,
): { level: number; title: string } | null {
	const match = line.match(/^(#{1,6})\s+(.+?)\s*$/);
	if (!match?.[1] || !match[2]) return null;
	const level = match[1].length;
	const title = match[2].replace(/\s+#+\s*$/, "").trim();
	if (!title) return null;
	return { level, title };
}

function extractMarkdownSections(fullText: string): MarkdownSection[] {
	const lines = fullText.split("\n");
	const sections: MarkdownSection[] = [];
	const headingStack: Array<{ level: number; title: string }> = [];

	let activeFence: { marker: "`" | "~"; len: number } | null = null;
	let currentSection: MarkdownSection = {
		headingPath: [],
		start: 0,
		end: 0,
		hasBody: false,
	};

	let offset = 0;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
		const lineStart = offset;
		const lineEnd = offset + line.length;
		offset = lineEnd + 1;

		const fence = parseFenceDelimiter(line);
		if (fence) {
			if (!activeFence) {
				activeFence = fence;
			} else if (
				activeFence.marker === fence.marker &&
				fence.len >= activeFence.len &&
				/^\s*(`+|~+)\s*$/.test(line)
			) {
				activeFence = null;
			}
		}

		const heading = !activeFence ? parseAtxHeading(line) : null;
		if (heading) {
			if (currentSection.hasBody && currentSection.end > currentSection.start) {
				sections.push(currentSection);
			}
			while (
				headingStack.length > 0 &&
				(headingStack[headingStack.length - 1]?.level ?? 0) >= heading.level
			) {
				headingStack.pop();
			}
			headingStack.push(heading);
			currentSection = {
				headingPath: headingStack.map((item) => item.title),
				start: lineStart,
				end: lineEnd,
				hasBody: false,
			};
			continue;
		}

		if (line.trim().length > 0) {
			currentSection.hasBody = true;
		}
		currentSection.end = lineEnd;
	}

	if (
		currentSection.end > currentSection.start &&
		(currentSection.hasBody || currentSection.headingPath.length > 0)
	) {
		sections.push(currentSection);
	}

	return sections;
}

function extractMarkdownDocument(
	ctx: DocumentExtractorContext,
): DocumentExtractionResult {
	const decoded = decodeUtf8DocumentText(ctx.buffer);
	if (decoded.status !== "ok") return { ...decoded, kind: "markdown" };

	const fullText = decoded.text;
	const lineOffsets = buildLineStartOffsets(fullText);
	const sections = extractMarkdownSections(fullText);
	const chunks: ExtractedChunk[] = [];

	for (const section of sections) {
		const spans = splitSpanStructured(
			fullText,
			section.start,
			section.end,
			ctx.chunkSize,
			ctx.chunkOverlap,
		);
		for (const span of spans) {
			const content = fullText.slice(span.start, span.end).trim();
			if (!content) continue;
			const lineStart = offsetToLineNumber(lineOffsets, span.start);
			const lineEnd = offsetToLineNumber(
				lineOffsets,
				Math.max(span.start, span.end - 1),
			);
			chunks.push({
				chunkIndex: chunks.length,
				content,
				tokenCount: estimateTokenCount(content),
				locator: {
					kind: "markdown",
					headingPath: [...section.headingPath],
					lineStart,
					lineEnd,
					excerpt: buildExcerpt(content),
				},
			});
		}
	}

	if (chunks.length === 0) {
		return {
			status: "skipped",
			skipReason: "empty_content",
			kind: "markdown",
			reason: "文档正文为空，已跳过索引",
		};
	}

	return {
		status: "ok",
		kind: "markdown",
		chunks,
	};
}

type IndexedTextUnit = {
	unit: number;
	start: number;
	end: number;
};

function sanitizeExtractedText(raw: string): string {
	// PostgreSQL text 列不允许 NUL 字节，统一清除并规范化换行符
	return raw.replaceAll("\0", "").replace(/\r\n?/g, "\n");
}

function joinIndexedUnits(items: Array<{ unit: number; text: string }>): {
	fullText: string;
	units: IndexedTextUnit[];
} {
	const units: IndexedTextUnit[] = [];
	const parts: string[] = [];
	let cursor = 0;

	for (const item of items) {
		if (parts.length > 0) {
			cursor += 2; // "\n\n"
		}
		const start = cursor;
		const end = start + item.text.length;
		parts.push(item.text);
		units.push({ unit: item.unit, start, end });
		cursor = end;
	}

	return { fullText: parts.join("\n\n"), units };
}

function resolveUnitRange(
	units: IndexedTextUnit[],
	spanStart: number,
	spanEnd: number,
): { startUnit: number; endUnit: number } {
	const firstUnit = units[0]?.unit ?? 1;
	const lastUnit = units[units.length - 1]?.unit ?? firstUnit;

	let startUnit = firstUnit;
	for (const item of units) {
		if (item.end > spanStart) {
			startUnit = item.unit;
			break;
		}
	}

	let endUnit = startUnit;
	for (const item of units) {
		if (item.start < spanEnd) {
			endUnit = item.unit;
		} else {
			break;
		}
	}

	return {
		startUnit,
		endUnit: Math.max(startUnit, Math.min(endUnit, lastUnit)),
	};
}

function isEncryptedPdfError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const name = "name" in error ? String(error.name) : "";
	const message = "message" in error ? String(error.message) : "";
	return (
		/password/i.test(name) ||
		/password|encrypted|no password given/i.test(message)
	);
}

async function extractPdfDocument(
	ctx: DocumentExtractorContext,
): Promise<DocumentExtractionResult> {
	if (ctx.buffer.length === 0) {
		return {
			status: "failed",
			kind: "pdf",
			reason: "PDF 文件为空或已损坏，无法解析",
		};
	}

	let pageTexts: string[];
	try {
		// 使用独立副本传入 PDF.js，避免底层 ArrayBuffer 被转移或污染原 Buffer
		const extracted = await extractText(new Uint8Array(ctx.buffer), {
			mergePages: false,
		});
		pageTexts = Array.isArray(extracted.text) ? extracted.text : [];
	} catch (error) {
		if (isEncryptedPdfError(error)) {
			return {
				status: "failed",
				kind: "pdf",
				reason: "PDF 文件已加密，无法提取正文",
			};
		}
		return {
			status: "failed",
			kind: "pdf",
			reason: "PDF 文件损坏或格式无效，无法解析",
		};
	}

	const nonEmptyPages: Array<{ unit: number; text: string }> = [];
	for (let i = 0; i < pageTexts.length; i += 1) {
		const cleaned = sanitizeExtractedText(pageTexts[i] ?? "").trim();
		if (cleaned.length > 0) {
			nonEmptyPages.push({ unit: i + 1, text: cleaned });
		}
	}

	if (nonEmptyPages.length === 0) {
		return {
			status: "skipped",
			skipReason: "no_text_layer",
			kind: "pdf",
			reason: "PDF 未检测到可提取文本层（可能为扫描版），已跳过索引",
		};
	}

	const { fullText, units } = joinIndexedUnits(nonEmptyPages);
	const spans = splitSpanStructured(
		fullText,
		0,
		fullText.length,
		ctx.chunkSize,
		ctx.chunkOverlap,
	);

	if (spans.length === 0) {
		return {
			status: "skipped",
			skipReason: "no_text_layer",
			kind: "pdf",
			reason: "PDF 未检测到可提取文本层（可能为扫描版），已跳过索引",
		};
	}

	const chunks: ExtractedChunk[] = spans.map((span, chunkIndex) => {
		const content = fullText.slice(span.start, span.end).trim();
		const { startUnit: pageStart, endUnit: pageEnd } = resolveUnitRange(
			units,
			span.start,
			span.end,
		);
		return {
			chunkIndex,
			content,
			tokenCount: estimateTokenCount(content),
			locator: {
				kind: "pdf",
				pageStart,
				pageEnd,
				excerpt: buildExcerpt(content),
			},
		};
	});

	return {
		status: "ok",
		kind: "pdf",
		chunks,
	};
}

async function extractDocxDocument(
	ctx: DocumentExtractorContext,
): Promise<DocumentExtractionResult> {
	if (ctx.buffer.length === 0) {
		return {
			status: "failed",
			kind: "docx",
			reason: "DOCX 文件为空或已损坏，无法解析",
		};
	}

	let rawText: string;
	try {
		const result = await mammoth.extractRawText({ buffer: ctx.buffer });
		rawText = sanitizeExtractedText(result.value ?? "");
	} catch {
		return {
			status: "failed",
			kind: "docx",
			reason: "DOCX 文件损坏或格式无效，无法解析",
		};
	}

	const paragraphs = rawText
		.split(/\n{2,}/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0);

	if (paragraphs.length === 0) {
		return {
			status: "skipped",
			skipReason: "empty_content",
			kind: "docx",
			reason: "DOCX 文档正文为空，已跳过索引",
		};
	}

	const { fullText, units } = joinIndexedUnits(
		paragraphs.map((text, index) => ({ unit: index + 1, text })),
	);
	const spans = splitSpanStructured(
		fullText,
		0,
		fullText.length,
		ctx.chunkSize,
		ctx.chunkOverlap,
	);

	if (spans.length === 0) {
		return {
			status: "skipped",
			skipReason: "empty_content",
			kind: "docx",
			reason: "DOCX 文档正文为空，已跳过索引",
		};
	}

	const chunks: ExtractedChunk[] = spans.map((span, chunkIndex) => {
		const content = fullText.slice(span.start, span.end).trim();
		const { startUnit: paragraphStart, endUnit: paragraphEnd } =
			resolveUnitRange(units, span.start, span.end);
		return {
			chunkIndex,
			content,
			tokenCount: estimateTokenCount(content),
			locator: {
				kind: "docx",
				paragraphStart,
				paragraphEnd,
				excerpt: buildExcerpt(content),
			},
		};
	});

	return {
		status: "ok",
		kind: "docx",
		chunks,
	};
}

/**
 * 格式提取器注册表：覆盖 markdown、text、pdf 与 docx 四类核心文档。
 */
const DOCUMENT_EXTRACTORS: Partial<Record<AiDocumentKind, DocumentExtractor>> =
	{
		markdown: extractMarkdownDocument,
		text: extractTextDocument,
		pdf: extractPdfDocument,
		docx: extractDocxDocument,
	};

export function registerDocumentExtractor(
	kind: AiDocumentKind,
	extractor: DocumentExtractor,
): () => void {
	const previous = DOCUMENT_EXTRACTORS[kind];
	DOCUMENT_EXTRACTORS[kind] = extractor;
	return () => {
		if (previous) {
			DOCUMENT_EXTRACTORS[kind] = previous;
		} else {
			delete DOCUMENT_EXTRACTORS[kind];
		}
	};
}

export function hasDocumentExtractor(kind: AiDocumentKind | null): boolean {
	return Boolean(kind && DOCUMENT_EXTRACTORS[kind]);
}

export function isAiIndexEligibleNode(node: {
	type?: string | null;
	name: string;
	extension?: string | null;
	mimeType?: string | null;
}): boolean {
	if (node.type && node.type !== "file") return false;
	return hasDocumentExtractor(classifyAiDocumentKind(node));
}

export async function extractDocument(input: {
	nodeName: string;
	extension?: string | null;
	mimeType?: string | null;
	buffer: Buffer;
	maxFileSizeMb?: number;
	chunkSize?: number;
	chunkOverlap?: number;
}): Promise<DocumentExtractionResult> {
	const kind = classifyAiDocumentKind({
		type: "file",
		name: input.nodeName,
		extension: input.extension ?? null,
		mimeType: input.mimeType ?? null,
	});
	const maxFileSizeMb = input.maxFileSizeMb ?? AI_DEFAULT_MAX_FILE_SIZE_MB;
	const maxFileSizeBytes = maxFileSizeMb * 1024 * 1024;
	const chunkSize = input.chunkSize ?? AI_DEFAULT_CHUNK_SIZE;
	const chunkOverlap = input.chunkOverlap ?? AI_DEFAULT_CHUNK_OVERLAP;

	const extractor = kind && DOCUMENT_EXTRACTORS[kind];
	if (!extractor) {
		return {
			status: "skipped",
			skipReason: "unsupported_format",
			kind,
			reason: "当前文件格式暂不支持文档索引",
		};
	}

	if (input.buffer.length > maxFileSizeBytes) {
		return {
			status: "skipped",
			skipReason: "size_exceeded",
			kind,
			reason: `文件体积超过 ${maxFileSizeMb}MB 上限，已跳过索引`,
		};
	}

	const tempFiles: string[] = [];
	try {
		return await extractor({
			nodeName: input.nodeName,
			mimeType: input.mimeType ?? null,
			extension: input.extension ?? null,
			buffer: input.buffer,
			maxFileSizeBytes,
			chunkSize,
			chunkOverlap,
			registerTempFile(filePath: string) {
				tempFiles.push(filePath);
			},
		});
	} finally {
		for (const filePath of tempFiles) {
			await rm(filePath, { force: true, recursive: true }).catch(
				() => undefined,
			);
		}
	}
}
