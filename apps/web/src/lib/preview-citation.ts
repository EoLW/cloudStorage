import type { Options as RehypeSanitizeSchema } from "rehype-sanitize";

import type { AiChunkLocator } from "./api-types";
import type { FileKind } from "./file-kinds";

export const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;
export const MAX_INDEXED_TEXT_PREVIEW_BYTES = 20 * 1024 * 1024;
export const MAX_OFFICE_PREVIEW_BYTES = 25 * 1024 * 1024;

export type TextPreviewMode = "full" | "oversized-citation" | "oversized-error";

/**
 * 判断纯文本 / 代码 / Markdown 文件的在线预览模式：
 * - <= 2MB：拉取并完整渲染；
 * - 2MB..20MB 且携带 AI 引用定位：优雅降级为命中摘录卡片 + 下载按钮，不拉取超大全文；
 * - 其余超限情况：保持原有超限报错。
 */
export function resolveTextPreviewMode(
	size: number,
	kind: FileKind,
	locator: AiChunkLocator | null,
): TextPreviewMode {
	if (kind !== "text" && kind !== "code" && kind !== "markdown") {
		return "full";
	}
	if (size <= MAX_TEXT_PREVIEW_BYTES) {
		return "full";
	}
	if (locator && size <= MAX_INDEXED_TEXT_PREVIEW_BYTES) {
		return "oversized-citation";
	}
	return "oversized-error";
}

export type PdfPreviewTarget = {
	src: string;
	frameKey: string;
	page: number | null;
};

/**
 * 生成 PDF 预览 URL（附加 `#page=N`）与强制重载键，确保切换命中页码时重新挂载 iframe。
 */
export function buildPdfPreviewTarget(
	contentSrc: string,
	nodeId: string,
	locator: AiChunkLocator | null,
): PdfPreviewTarget {
	const baseSrc = contentSrc.split("#")[0] ?? contentSrc;
	if (
		locator?.kind === "pdf" &&
		Number.isInteger(locator.pageStart) &&
		locator.pageStart >= 1
	) {
		const page = locator.pageStart;
		return {
			src: `${baseSrc}#page=${page}`,
			frameKey: `${nodeId}:pdf:page-${page}`,
			page,
		};
	}
	return {
		src: baseSrc,
		frameKey: `${nodeId}:pdf`,
		page: null,
	};
}

export type TextPreviewLine = {
	lineNumber: number;
	text: string;
	highlighted: boolean;
	isFirstMatch: boolean;
};

/**
 * 将文本 / 代码按行切分，并按引用行区间（1-based 闭区间）计算高亮标记。
 */
export function buildTextPreviewLines(
	rawText: string,
	locator: AiChunkLocator | null,
): {
	lines: TextPreviewLine[];
	firstMatchLine: number | null;
} {
	const normalized = rawText.replace(/\r\n?/g, "\n");
	const rawLines = normalized.split("\n");
	const range =
		locator && (locator.kind === "text" || locator.kind === "markdown")
			? {
					start: Math.max(1, locator.lineStart),
					end: Math.max(locator.lineStart, locator.lineEnd),
				}
			: null;

	let firstMatchLine: number | null = null;
	const lines: TextPreviewLine[] = rawLines.map((text, index) => {
		const lineNumber = index + 1;
		const highlighted =
			range !== null && lineNumber >= range.start && lineNumber <= range.end;
		const isFirstMatch = highlighted && firstMatchLine === null;
		if (isFirstMatch) {
			firstMatchLine = lineNumber;
		}
		return {
			lineNumber,
			text,
			highlighted,
			isFirstMatch,
		};
	});

	return { lines, firstMatchLine };
}

// ============================================================================
// Markdown 确定性标题锚点与安全清洗白名单
// ============================================================================

export const MARKDOWN_HEADING_ID_PREFIX = "md-heading-";
export const MARKDOWN_HEADING_ID_REGEX = /^md-heading-[a-z0-9-]+$/;

const HEADING_TAG_LEVELS: Record<string, number> = {
	h1: 1,
	h2: 2,
	h3: 3,
	h4: 4,
	h5: 5,
	h6: 6,
};

/**
 * 规范化 Markdown 标题文本（剥离常见行内标记并合并空白），
 * 使服务端 ATX 标题提取与前端 HAST 标题纯文本能够稳定对齐。
 */
export function normalizeMarkdownHeadingText(raw: string): string {
	return raw
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/`([^`]*)`/g, "$1")
		.replace(/(\*\*|__|\*|_|~~)/g, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
}

function fnv1aHex(input: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}

function toAsciiSlug(text: string): string {
	const slug = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 24);
	return slug;
}

/**
 * 根据标题层级路径生成确定性锚点 ID（纯 ASCII，符合 `MARKDOWN_HEADING_ID_REGEX`）。
 */
export function createMarkdownHeadingId(
	headingPath: readonly string[],
	occurrence = 1,
): string {
	const normalizedSegments = headingPath
		.map(normalizeMarkdownHeadingText)
		.filter(Boolean);
	const key = normalizedSegments.join(" / ") || "section";
	const hash = fnv1aHex(key);
	const leafSlug = toAsciiSlug(
		normalizedSegments[normalizedSegments.length - 1] ?? "",
	);
	const base = leafSlug
		? `${MARKDOWN_HEADING_ID_PREFIX}${leafSlug}-${hash}`
		: `${MARKDOWN_HEADING_ID_PREFIX}${hash}`;
	return occurrence > 1 ? `${base}-${occurrence}` : base;
}

export type MarkdownHeadingEntry = {
	level: number;
	title: string;
	headingPath: string[];
	lineNumber: number;
	id: string;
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

/**
 * 从 Markdown 原文提取所有 ATX 标题、行号及其确定性锚点 ID（与服务端分块器规则一致）。
 */
export function extractMarkdownHeadingsWithIds(
	markdown: string,
): MarkdownHeadingEntry[] {
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
	const stack: Array<{ level: number; title: string }> = [];
	const occurrences = new Map<string, number>();
	const entries: MarkdownHeadingEntry[] = [];
	let activeFence: { marker: "`" | "~"; len: number } | null = null;

	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i] ?? "";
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

		if (activeFence) {
			continue;
		}

		const heading = parseAtxHeading(line);
		if (!heading) {
			continue;
		}

		while (
			stack.length > 0 &&
			(stack[stack.length - 1]?.level ?? 0) >= heading.level
		) {
			stack.pop();
		}
		stack.push(heading);

		const headingPath = stack.map((item) => item.title);
		const normalizedKey = headingPath
			.map(normalizeMarkdownHeadingText)
			.filter(Boolean)
			.join(" / ");
		const count = (occurrences.get(normalizedKey) ?? 0) + 1;
		occurrences.set(normalizedKey, count);

		entries.push({
			level: heading.level,
			title: heading.title,
			headingPath,
			lineNumber: i + 1,
			id: createMarkdownHeadingId(headingPath, count),
		});
	}

	return entries;
}

export type MarkdownCitationTarget = {
	targetId: string | null;
	matchedBy: "headingPath" | "leafHeading" | "lineFallback" | null;
};

/**
 * 按引用定位解析 Markdown 目标标题锚点：
 * 1. 优先精确匹配 `headingPath`；
 * 2. 次选匹配末级标题；
 * 3. 最后按 `lineStart` 回退至最近所属标题。
 */
export function resolveMarkdownCitationTarget(
	markdown: string,
	locator: AiChunkLocator | null,
): MarkdownCitationTarget {
	if (locator?.kind !== "markdown") {
		return { targetId: null, matchedBy: null };
	}

	const headings = extractMarkdownHeadingsWithIds(markdown);
	if (headings.length === 0) {
		return { targetId: null, matchedBy: null };
	}

	const targetPath = locator.headingPath
		.map(normalizeMarkdownHeadingText)
		.filter(Boolean);

	if (targetPath.length > 0) {
		const targetPathKey = targetPath.join(" / ");
		const exactCandidates = headings.filter(
			(item) =>
				item.headingPath
					.map(normalizeMarkdownHeadingText)
					.filter(Boolean)
					.join(" / ") === targetPathKey,
		);
		if (exactCandidates.length > 0) {
			const best = exactCandidates.reduce((prev, curr) =>
				Math.abs(curr.lineNumber - locator.lineStart) <
				Math.abs(prev.lineNumber - locator.lineStart)
					? curr
					: prev,
			);
			return { targetId: best.id, matchedBy: "headingPath" };
		}

		const leafTarget = targetPath[targetPath.length - 1];
		if (leafTarget) {
			const leafCandidates = headings.filter(
				(item) => normalizeMarkdownHeadingText(item.title) === leafTarget,
			);
			if (leafCandidates.length > 0) {
				const best = leafCandidates.reduce((prev, curr) =>
					Math.abs(curr.lineNumber - locator.lineStart) <
					Math.abs(prev.lineNumber - locator.lineStart)
						? curr
						: prev,
				);
				return { targetId: best.id, matchedBy: "leafHeading" };
			}
		}
	}

	// 行号兜底：找到不晚于 lineStart 的最近标题；若在首标题之前则取首标题
	let fallbackHeading: MarkdownHeadingEntry | null = null;
	for (const item of headings) {
		if (item.lineNumber <= locator.lineStart) {
			fallbackHeading = item;
		} else {
			break;
		}
	}
	const chosen = fallbackHeading ?? headings[0] ?? null;
	return chosen
		? { targetId: chosen.id, matchedBy: "lineFallback" }
		: { targetId: null, matchedBy: null };
}

type HastNodeLike = {
	type?: string;
	tagName?: string;
	value?: string;
	properties?: Record<string, unknown>;
	children?: HastNodeLike[];
};

function extractHastText(node: HastNodeLike): string {
	if (node.type === "text" && typeof node.value === "string") {
		return node.value;
	}
	if (!Array.isArray(node.children)) {
		return "";
	}
	return node.children.map(extractHastText).join("");
}

/**
 * Rehype 插件：为 Markdown 渲染树中的 `h1`–`h6` 节点赋予确定性锚点 ID。
 */
export function rehypeMarkdownHeadingAnchors() {
	return (tree: HastNodeLike) => {
		const stack: Array<{ level: number; title: string }> = [];
		const occurrences = new Map<string, number>();

		function visit(node: HastNodeLike) {
			if (node.type === "element" && typeof node.tagName === "string") {
				const level = HEADING_TAG_LEVELS[node.tagName.toLowerCase()];
				if (level) {
					const title = extractHastText(node).trim();
					while (
						stack.length > 0 &&
						(stack[stack.length - 1]?.level ?? 0) >= level
					) {
						stack.pop();
					}
					stack.push({ level, title });

					const headingPath = stack.map((item) => item.title);
					const normalizedKey = headingPath
						.map(normalizeMarkdownHeadingText)
						.filter(Boolean)
						.join(" / ");
					const count = (occurrences.get(normalizedKey) ?? 0) + 1;
					occurrences.set(normalizedKey, count);

					if (!node.properties) {
						node.properties = {};
					}
					node.properties.id = createMarkdownHeadingId(headingPath, count);
				}
			}

			if (Array.isArray(node.children)) {
				for (const child of node.children) {
					visit(child);
				}
			}
		}

		visit(tree);
	};
}

/**
 * 基于 `rehype-sanitize` 默认安全白名单构造 Markdown 清洗配置：
 * 保持全部零脚本防线，仅对 `h1`–`h6` 显式放行符合 `MARKDOWN_HEADING_ID_REGEX` 的确定性 `id`。
 */
export function createMarkdownSanitizeSchema(
	baseSchema: RehypeSanitizeSchema,
): RehypeSanitizeSchema {
	const baseAttributes = baseSchema.attributes ?? {};
	const nextAttributes: NonNullable<RehypeSanitizeSchema["attributes"]> = {
		...baseAttributes,
	};

	for (const tag of ["h1", "h2", "h3", "h4", "h5", "h6"] as const) {
		const existing = baseAttributes[tag] ?? [];
		nextAttributes[tag] = [...existing, ["id", MARKDOWN_HEADING_ID_REGEX]];
	}

	return {
		...baseSchema,
		clobberPrefix: "",
		attributes: nextAttributes,
	};
}

// ============================================================================
// DOCX 严格白名单安全清洗与段落高亮（ADR-0004 零脚本底线）
// ============================================================================

export type SafeDocxTag =
	| "p"
	| "h1"
	| "h2"
	| "h3"
	| "h4"
	| "h5"
	| "h6"
	| "ul"
	| "ol"
	| "li"
	| "blockquote"
	| "pre"
	| "table"
	| "thead"
	| "tbody"
	| "tfoot"
	| "tr"
	| "th"
	| "td"
	| "hr"
	| "div"
	| "strong"
	| "b"
	| "em"
	| "i"
	| "u"
	| "s"
	| "del"
	| "sub"
	| "sup"
	| "code"
	| "br"
	| "span"
	| "a"
	| "img"
	| "mark";

export type SafeDocxProps = {
	href?: string;
	target?: "_blank";
	rel?: "noopener noreferrer";
	src?: string;
	alt?: string;
	colSpan?: number;
	rowSpan?: number;
	start?: number;
};

export type SanitizedDocxNode =
	| {
			type: "text";
			value: string;
	  }
	| {
			type: "element";
			tag: SafeDocxTag;
			props: SafeDocxProps;
			children: SanitizedDocxNode[];
			paragraphIndex?: number;
			highlighted?: boolean;
			isFirstMatch?: boolean;
	  };

const ALLOWED_DOCX_TAGS = new Set<string>([
	"p",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"ul",
	"ol",
	"li",
	"blockquote",
	"pre",
	"table",
	"thead",
	"tbody",
	"tfoot",
	"tr",
	"th",
	"td",
	"hr",
	"div",
	"strong",
	"b",
	"em",
	"i",
	"u",
	"s",
	"del",
	"sub",
	"sup",
	"code",
	"br",
	"span",
	"a",
	"img",
	"mark",
]);

const VOID_HTML_TAGS = new Set<string>([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

/**
 * 危险容器标签：剥离标签及其全部子内容（防止可执行脚本、样式注入或嵌套载体残留）。
 */
const DROP_WITH_CONTENT_TAGS = new Set<string>([
	"script",
	"style",
	"iframe",
	"object",
	"embed",
	"applet",
	"svg",
	"math",
	"template",
	"noscript",
	"head",
	"meta",
	"link",
	"base",
	"form",
	"input",
	"textarea",
	"select",
	"button",
	"option",
	"title",
	"frame",
	"frameset",
]);

const RAW_TEXT_DROP_TAGS = new Set<string>(["script", "style", "title"]);

const PARAGRAPH_CANDIDATE_TAGS = new Set<SafeDocxTag>([
	"p",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"li",
	"blockquote",
	"pre",
	"tr",
]);

const NAMED_HTML_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00a0",
	colon: ":",
	tab: "\t",
	newline: "\n",
};

function decodeHtmlEntities(input: string): string {
	return input.replace(
		/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi,
		(
			match,
			hex: string | undefined,
			dec: string | undefined,
			named: string | undefined,
		) => {
			if (hex) {
				const codePoint = Number.parseInt(hex, 16);
				if (
					Number.isFinite(codePoint) &&
					codePoint > 0 &&
					codePoint <= 0x10ffff
				) {
					return String.fromCodePoint(codePoint);
				}
				return "";
			}
			if (dec) {
				const codePoint = Number.parseInt(dec, 10);
				if (
					Number.isFinite(codePoint) &&
					codePoint > 0 &&
					codePoint <= 0x10ffff
				) {
					return String.fromCodePoint(codePoint);
				}
				return "";
			}
			if (named) {
				const mapped = NAMED_HTML_ENTITIES[named.toLowerCase()];
				if (mapped !== undefined) {
					return mapped;
				}
			}
			return match;
		},
	);
}

function escapeHtmlText(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function escapeHtmlAttr(value: string): string {
	return escapeHtmlText(value)
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function stripControlCharsAndSpaces(input: string): string {
	let result = "";
	for (let i = 0; i < input.length; i += 1) {
		if (input.charCodeAt(i) > 0x20) {
			result += input[i];
		}
	}
	return result;
}

function sanitizeHref(rawValue: string): string | null {
	const decoded = decodeHtmlEntities(rawValue).trim();
	// 去除 ASCII 控制字符与空白再校验协议，阻断 `java\tscript:` / `&#106;avascript:` 等绕过
	const normalizedForProtocol =
		stripControlCharsAndSpaces(decoded).toLowerCase();
	if (
		normalizedForProtocol.startsWith("http://") ||
		normalizedForProtocol.startsWith("https://") ||
		normalizedForProtocol.startsWith("mailto:")
	) {
		return decoded;
	}
	return null;
}

const SAFE_DATA_IMAGE_REGEX =
	/^data:image\/(png|jpeg|jpg|gif|webp|avif|bmp);base64,[a-z0-9+/=\s]+$/i;

function sanitizeImageSrc(rawValue: string): string | null {
	const decoded = decodeHtmlEntities(rawValue).trim();
	const normalizedForProtocol =
		stripControlCharsAndSpaces(decoded).toLowerCase();
	if (
		normalizedForProtocol.startsWith("http://") ||
		normalizedForProtocol.startsWith("https://")
	) {
		return decoded;
	}
	if (SAFE_DATA_IMAGE_REGEX.test(decoded)) {
		return decoded;
	}
	return null;
}

function parsePositiveIntAttr(rawValue: string): number | undefined {
	const parsed = Number.parseInt(decodeHtmlEntities(rawValue).trim(), 10);
	if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 1000) {
		return parsed;
	}
	return undefined;
}

function parseTagAttributes(attrSlice: string): Map<string, string> {
	const attrs = new Map<string, string>();
	let i = 0;
	const len = attrSlice.length;

	while (i < len) {
		while (i < len && /[\s/]/.test(attrSlice[i] ?? "")) {
			i += 1;
		}
		if (i >= len) break;

		const nameStart = i;
		while (i < len && !/[\s=/>]/.test(attrSlice[i] ?? "")) {
			i += 1;
		}
		const name = attrSlice.slice(nameStart, i).toLowerCase();
		if (!name) {
			i += 1;
			continue;
		}

		while (i < len && /\s/.test(attrSlice[i] ?? "")) {
			i += 1;
		}

		let value = "";
		if (attrSlice[i] === "=") {
			i += 1;
			while (i < len && /\s/.test(attrSlice[i] ?? "")) {
				i += 1;
			}
			const quote = attrSlice[i];
			if (quote === '"' || quote === "'") {
				i += 1;
				const valueStart = i;
				while (i < len && attrSlice[i] !== quote) {
					i += 1;
				}
				value = attrSlice.slice(valueStart, i);
				if (attrSlice[i] === quote) {
					i += 1;
				}
			} else {
				const valueStart = i;
				while (i < len && !/[\s>]/.test(attrSlice[i] ?? "")) {
					i += 1;
				}
				value = attrSlice.slice(valueStart, i);
			}
		}

		if (!attrs.has(name)) {
			attrs.set(name, value);
		}
	}

	return attrs;
}

function buildSafeDocxProps(
	tag: SafeDocxTag,
	rawAttrs: Map<string, string>,
): SafeDocxProps {
	const props: SafeDocxProps = {};
	if (tag === "a") {
		const rawHref = rawAttrs.get("href");
		if (rawHref !== undefined) {
			const safeHref = sanitizeHref(rawHref);
			if (safeHref) {
				props.href = safeHref;
				props.target = "_blank";
				props.rel = "noopener noreferrer";
			}
		}
	} else if (tag === "img") {
		const rawSrc = rawAttrs.get("src");
		if (rawSrc !== undefined) {
			const safeSrc = sanitizeImageSrc(rawSrc);
			if (safeSrc) {
				props.src = safeSrc;
			}
		}
		const rawAlt = rawAttrs.get("alt");
		if (rawAlt !== undefined) {
			props.alt = decodeHtmlEntities(rawAlt);
		}
	} else if (tag === "td" || tag === "th") {
		const colspan = rawAttrs.get("colspan");
		if (colspan !== undefined) {
			const parsed = parsePositiveIntAttr(colspan);
			if (parsed !== undefined) props.colSpan = parsed;
		}
		const rowspan = rawAttrs.get("rowspan");
		if (rowspan !== undefined) {
			const parsed = parsePositiveIntAttr(rowspan);
			if (parsed !== undefined) props.rowSpan = parsed;
		}
	} else if (tag === "ol") {
		const start = rawAttrs.get("start");
		if (start !== undefined) {
			const parsed = parsePositiveIntAttr(start);
			if (parsed !== undefined) props.start = parsed;
		}
	}
	return props;
}

function findTagEnd(html: string, start: number): number {
	let quote: '"' | "'" | null = null;
	for (let i = start; i < html.length; i += 1) {
		const ch = html[i];
		if (quote) {
			if (ch === quote) {
				quote = null;
			}
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === ">") {
			return i;
		}
	}
	return -1;
}

function parseAndSanitizeHtml(rawHtml: string): SanitizedDocxNode[] {
	const rootChildren: SanitizedDocxNode[] = [];
	const openStack: Array<{
		tag: SafeDocxTag;
		node: Extract<SanitizedDocxNode, { type: "element" }>;
	}> = [];
	const droppedStack: string[] = [];

	const currentChildren = () =>
		openStack.length > 0
			? (openStack[openStack.length - 1]?.node.children ?? rootChildren)
			: rootChildren;

	const appendText = (rawText: string) => {
		if (droppedStack.length > 0 || !rawText) {
			return;
		}
		const decoded = decodeHtmlEntities(rawText);
		if (!decoded) {
			return;
		}
		const siblings = currentChildren();
		const prev = siblings[siblings.length - 1];
		if (prev && prev.type === "text") {
			prev.value += decoded;
		} else {
			siblings.push({ type: "text", value: decoded });
		}
	};

	let cursor = 0;
	const len = rawHtml.length;

	while (cursor < len) {
		const lt = rawHtml.indexOf("<", cursor);
		if (lt === -1) {
			appendText(rawHtml.slice(cursor));
			break;
		}

		if (lt > cursor) {
			appendText(rawHtml.slice(cursor, lt));
		}

		// HTML 注释 <!-- ... -->
		if (rawHtml.startsWith("<!--", lt)) {
			const end = rawHtml.indexOf("-->", lt + 4);
			cursor = end === -1 ? len : end + 3;
			continue;
		}

		// DOCTYPE / CDATA / 声明 <! ... > 或 <? ... >
		const nextChar = rawHtml[lt + 1];
		if (nextChar === "!" || nextChar === "?") {
			const end = rawHtml.indexOf(">", lt + 2);
			cursor = end === -1 ? len : end + 1;
			continue;
		}

		// 闭合标签 </tag>
		if (nextChar === "/") {
			const gt = rawHtml.indexOf(">", lt + 2);
			if (gt === -1) {
				cursor = len;
				break;
			}
			const closeTag = rawHtml
				.slice(lt + 2, gt)
				.trim()
				.toLowerCase();

			if (droppedStack.length > 0) {
				for (let idx = droppedStack.length - 1; idx >= 0; idx -= 1) {
					if (droppedStack[idx] === closeTag) {
						droppedStack.length = idx;
						break;
					}
				}
			} else if (ALLOWED_DOCX_TAGS.has(closeTag)) {
				for (let idx = openStack.length - 1; idx >= 0; idx -= 1) {
					if (openStack[idx]?.tag === closeTag) {
						openStack.length = idx;
						break;
					}
				}
			}
			cursor = gt + 1;
			continue;
		}

		// 非法起始字符（孤立 `<`）
		if (!nextChar || !/[a-zA-Z]/.test(nextChar)) {
			appendText("<");
			cursor = lt + 1;
			continue;
		}

		const gt = findTagEnd(rawHtml, lt + 1);
		if (gt === -1) {
			// 未闭合的残缺标签直接丢弃，避免截断注入
			cursor = len;
			break;
		}

		const inner = rawHtml.slice(lt + 1, gt);
		const tagNameMatch = inner.match(/^([a-zA-Z][a-zA-Z0-9:-]*)/);
		if (!tagNameMatch?.[1]) {
			cursor = gt + 1;
			continue;
		}

		const tagName = tagNameMatch[1].toLowerCase();
		const rest = inner.slice(tagNameMatch[1].length);
		const isSelfClosing = /\/\s*$/.test(rest) || VOID_HTML_TAGS.has(tagName);

		// 处于危险容器丢弃态
		if (droppedStack.length > 0) {
			if (!isSelfClosing && DROP_WITH_CONTENT_TAGS.has(tagName)) {
				droppedStack.push(tagName);
			}
			cursor = gt + 1;
			continue;
		}

		// 遇到危险容器标签：丢弃标签及其全部内部内容
		if (DROP_WITH_CONTENT_TAGS.has(tagName)) {
			if (!isSelfClosing) {
				if (RAW_TEXT_DROP_TAGS.has(tagName)) {
					const closeRegex = new RegExp(`</${tagName}\\s*>`, "i");
					const remaining = rawHtml.slice(gt + 1);
					const closeMatch = closeRegex.exec(remaining);
					cursor = closeMatch
						? gt + 1 + closeMatch.index + closeMatch[0].length
						: len;
					continue;
				}
				droppedStack.push(tagName);
			}
			cursor = gt + 1;
			continue;
		}

		// 未在白名单内的普通标签：剥离标签本身，保留其安全子内容
		if (!ALLOWED_DOCX_TAGS.has(tagName)) {
			cursor = gt + 1;
			continue;
		}

		const safeTag = tagName as SafeDocxTag;
		const rawAttrs = parseTagAttributes(rest);
		const safeProps = buildSafeDocxProps(safeTag, rawAttrs);

		// 无合法 `src` 的 `<img>` 直接丢弃，防止破图与残留
		if (safeTag === "img" && !safeProps.src) {
			cursor = gt + 1;
			continue;
		}

		const elementNode: Extract<SanitizedDocxNode, { type: "element" }> = {
			type: "element",
			tag: safeTag,
			props: safeProps,
			children: [],
		};

		currentChildren().push(elementNode);
		if (!isSelfClosing) {
			openStack.push({ tag: safeTag, node: elementNode });
		}
		cursor = gt + 1;
	}

	return rootChildren;
}

function extractSanitizedNodeText(node: SanitizedDocxNode): string {
	if (node.type === "text") {
		return node.value;
	}
	return node.children.map(extractSanitizedNodeText).join("");
}

function hasNestedParagraphCandidate(
	node: Extract<SanitizedDocxNode, { type: "element" }>,
): boolean {
	for (const child of node.children) {
		if (child.type === "element") {
			if (PARAGRAPH_CANDIDATE_TAGS.has(child.tag)) {
				return true;
			}
			if (hasNestedParagraphCandidate(child)) {
				return true;
			}
		}
	}
	return false;
}

function annotateDocxParagraphs(
	nodes: SanitizedDocxNode[],
	locator: AiChunkLocator | null,
): {
	paragraphCount: number;
	firstMatchParagraph: number | null;
} {
	const paragraphNodes: Array<Extract<SanitizedDocxNode, { type: "element" }>> =
		[];

	function collect(list: SanitizedDocxNode[]) {
		for (const node of list) {
			if (node.type !== "element") {
				continue;
			}
			const isCandidate = PARAGRAPH_CANDIDATE_TAGS.has(node.tag);
			if (isCandidate && !hasNestedParagraphCandidate(node)) {
				const text = extractSanitizedNodeText(node).trim();
				if (text.length > 0) {
					const index = paragraphNodes.length + 1;
					node.paragraphIndex = index;
					paragraphNodes.push(node);
				}
				continue;
			}
			collect(node.children);
		}
	}

	collect(nodes);

	let firstMatchParagraph: number | null = null;
	if (locator?.kind === "docx") {
		const start = Math.max(1, locator.paragraphStart);
		const end = Math.max(start, locator.paragraphEnd);

		for (const node of paragraphNodes) {
			const idx = node.paragraphIndex;
			if (idx !== undefined && idx >= start && idx <= end) {
				node.highlighted = true;
				if (firstMatchParagraph === null) {
					node.isFirstMatch = true;
					firstMatchParagraph = idx;
				}
			}
		}

		// 若段落区间超出或因排版差异未命中，按摘录片段兜底匹配
		if (firstMatchParagraph === null && locator.excerpt.trim().length > 0) {
			const snippet = locator.excerpt
				.replace(/…$/, "")
				.replace(/\s+/g, " ")
				.trim()
				.slice(0, 32)
				.toLowerCase();
			if (snippet.length >= 4) {
				for (const node of paragraphNodes) {
					const text = extractSanitizedNodeText(node)
						.replace(/\s+/g, " ")
						.trim()
						.toLowerCase();
					if (text.includes(snippet)) {
						node.highlighted = true;
						node.isFirstMatch = true;
						firstMatchParagraph = node.paragraphIndex ?? null;
						break;
					}
				}
			}
		}
	}

	return {
		paragraphCount: paragraphNodes.length,
		firstMatchParagraph,
	};
}

/**
 * 将清洗后的 DOCX 安全 AST 序列化为转义后的 HTML 字符串（用于审计与测试验证）。
 */
export function serializeSanitizedDocxNodes(
	nodes: readonly SanitizedDocxNode[],
): string {
	return nodes
		.map((node) => {
			if (node.type === "text") {
				return escapeHtmlText(node.value);
			}
			const attrParts: string[] = [];
			if (node.props.href) {
				attrParts.push(`href="${escapeHtmlAttr(node.props.href)}"`);
			}
			if (node.props.target) {
				attrParts.push(`target="${escapeHtmlAttr(node.props.target)}"`);
			}
			if (node.props.rel) {
				attrParts.push(`rel="${escapeHtmlAttr(node.props.rel)}"`);
			}
			if (node.props.src) {
				attrParts.push(`src="${escapeHtmlAttr(node.props.src)}"`);
			}
			if (node.props.alt !== undefined) {
				attrParts.push(`alt="${escapeHtmlAttr(node.props.alt)}"`);
			}
			if (node.props.colSpan !== undefined) {
				attrParts.push(`colspan="${node.props.colSpan}"`);
			}
			if (node.props.rowSpan !== undefined) {
				attrParts.push(`rowspan="${node.props.rowSpan}"`);
			}
			if (node.props.start !== undefined) {
				attrParts.push(`start="${node.props.start}"`);
			}
			if (node.paragraphIndex !== undefined) {
				attrParts.push(`data-paragraph-index="${node.paragraphIndex}"`);
			}
			if (node.highlighted) {
				attrParts.push('data-citation-hit="true"');
			}
			if (node.isFirstMatch) {
				attrParts.push('data-citation-first="true"');
			}

			const attrString = attrParts.length > 0 ? ` ${attrParts.join(" ")}` : "";
			if (node.tag === "br" || node.tag === "hr" || node.tag === "img") {
				return `<${node.tag}${attrString} />`;
			}
			const innerHtml = serializeSanitizedDocxNodes(node.children);
			return `<${node.tag}${attrString}>${innerHtml}</${node.tag}>`;
		})
		.join("");
}

export type SanitizedDocxResult = {
	nodes: SanitizedDocxNode[];
	html: string;
	paragraphCount: number;
	firstMatchParagraph: number | null;
};

/**
 * 对 mammoth 转换出的 DOCX HTML 执行严格白名单安全清洗（零脚本 / 零事件处理器 / 零危险协议），
 * 并按 `locator` 标注 1-based 段落索引与高亮标记。
 */
export function sanitizeDocxHtml(
	rawHtml: string,
	locator: AiChunkLocator | null = null,
): SanitizedDocxResult {
	const nodes = parseAndSanitizeHtml(rawHtml);
	const { paragraphCount, firstMatchParagraph } = annotateDocxParagraphs(
		nodes,
		locator,
	);
	return {
		nodes,
		html: serializeSanitizedDocxNodes(nodes),
		paragraphCount,
		firstMatchParagraph,
	};
}
