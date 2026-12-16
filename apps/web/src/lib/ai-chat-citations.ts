import type { AiChatCitation, AiChunkLocator } from "./api-types";

export type CitationSegment =
	| {
			type: "text";
			text: string;
	  }
	| {
			type: "citation";
			index: number;
			citation: AiChatCitation;
	  };

const CITATION_MARKER_REGEX = /\[(\d+)\]/g;

/**
 * 将回答正文按引用编号 `[n]` 拆分为文本与合法引用角标片段。
 * 仅当 `1 <= n <= citations.length` 且存在对应引用时才渲染角标；
 * 越界幻觉编号（如 `[0]`、`[99]`）自动降级为普通文本，不渲染坏链。
 */
export function parseCitationSegments(
	content: string,
	citations: readonly AiChatCitation[],
): CitationSegment[] {
	if (!content) {
		return [];
	}

	const citationByIndex = new Map<number, AiChatCitation>();
	for (const citation of citations) {
		if (
			Number.isInteger(citation.index) &&
			citation.index >= 1 &&
			citation.index <= citations.length &&
			!citationByIndex.has(citation.index)
		) {
			citationByIndex.set(citation.index, citation);
		}
	}

	const segments: CitationSegment[] = [];
	let lastIndex = 0;

	const appendText = (text: string) => {
		if (!text) {
			return;
		}
		const prev = segments[segments.length - 1];
		if (prev && prev.type === "text") {
			prev.text += text;
		} else {
			segments.push({ type: "text", text });
		}
	};

	for (const match of content.matchAll(CITATION_MARKER_REGEX)) {
		const fullMatch = match[0];
		const rawNumber = match[1];
		const start = match.index ?? 0;

		if (start > lastIndex) {
			appendText(content.slice(lastIndex, start));
		}

		const num = Number.parseInt(rawNumber ?? "", 10);
		const isInRange =
			Number.isInteger(num) && num >= 1 && num <= citations.length;
		const matchedCitation = isInRange ? citationByIndex.get(num) : undefined;

		if (matchedCitation) {
			segments.push({
				type: "citation",
				index: num,
				citation: matchedCitation,
			});
		} else {
			appendText(fullMatch);
		}

		lastIndex = start + fullMatch.length;
	}

	if (lastIndex < content.length) {
		appendText(content.slice(lastIndex));
	}

	return segments;
}

/**
 * 格式化引用定位元数据的可读标签，用于角标提示与来源列表展示。
 */
export function formatCitationLocator(locator: AiChunkLocator): string {
	switch (locator.kind) {
		case "pdf":
			return locator.pageStart === locator.pageEnd
				? `第 ${locator.pageStart} 页`
				: `第 ${locator.pageStart}–${locator.pageEnd} 页`;
		case "docx":
			return locator.paragraphStart === locator.paragraphEnd
				? `第 ${locator.paragraphStart} 段`
				: `第 ${locator.paragraphStart}–${locator.paragraphEnd} 段`;
		case "markdown": {
			const heading = locator.headingPath.filter(Boolean).join(" / ");
			const lines =
				locator.lineStart === locator.lineEnd
					? `第 ${locator.lineStart} 行`
					: `第 ${locator.lineStart}–${locator.lineEnd} 行`;
			return heading ? `${heading} · ${lines}` : lines;
		}
		case "text":
			return locator.lineStart === locator.lineEnd
				? `第 ${locator.lineStart} 行`
				: `第 ${locator.lineStart}–${locator.lineEnd} 行`;
	}
}

export function formatCitationTooltip(citation: AiChatCitation): string {
	const locatorLabel = formatCitationLocator(citation.locator);
	const excerpt = citation.locator.excerpt.trim();
	const preview =
		excerpt.length > 100 ? `${excerpt.slice(0, 100).trimEnd()}…` : excerpt;
	return preview
		? `[${citation.index}] ${citation.nodeName}（${locatorLabel}）\n${preview}`
		: `[${citation.index}] ${citation.nodeName}（${locatorLabel}）`;
}
