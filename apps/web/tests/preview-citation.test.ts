import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { describe, expect, it, vi } from "vitest";

import {
	applyMarkdownCitation,
	buildPdfPreviewTarget,
	buildTextPreviewBlocks,
	createMarkdownHeadingId,
	createMarkdownSanitizeSchema,
	MARKDOWN_HEADING_ID_REGEX,
	MAX_INDEXED_TEXT_PREVIEW_BYTES,
	MAX_TEXT_PREVIEW_BYTES,
	rehypeMarkdownHeadingAnchors,
	resolveTextPreviewMode,
	sanitizeDocxHtml,
} from "../src/lib/preview-citation";

describe("preview-citation: DOCX sanitization (ADR-0004)", () => {
	it("strips scripts, event handlers, dangerous tags, and executable URLs while preserving safe semantics", () => {
		const maliciousHtml = [
			"<h1>安全审查报告</h1>",
			'<p onclick="alert(1)" style="background:url(javascript:alert(1))">正文第一段</p>',
			'<script>window.__xss = 1; alert("xss")</script>',
			'<SCRIPT SRC="https://evil.example/x.js"></SCRIPT>',
			'<img src="x" onerror="alert(2)" alt="bad" />',
			'<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+" alt="svg-xss" />',
			'<img src="data:image/png;base64,iVBORw0KGgo=" alt="合法截图" />',
			'<a href="javascript:alert(3)" onmouseover="alert(4)">危险链接1</a>',
			'<a href="&#106;avascript:alert(5)">实体绕过链接</a>',
			'<a href="java\tscript:alert(6)">控制符绕过链接</a>',
			'<a href="vbscript:msgbox(1)">VBS链接</a>',
			'<a href="https://example.com/docs">合法外链</a>',
			'<svg onload="alert(7)"><script>alert(8)</script><circle r="10"/></svg>',
			'<iframe src="https://evil.example" srcdoc="<script>alert(9)</script>"></iframe>',
			'<object data="data:text/html,<script>alert(10)</script>"></object>',
			'<embed src="https://evil.example/a.swf" />',
			"<style>body { display: none; }</style>",
			'<table><tbody><tr><td colspan="2" onclick="evil()">汇总</td></tr></tbody></table>',
		].join("");

		const result = sanitizeDocxHtml(maliciousHtml);
		const out = result.html;

		// 危险标签、内容与事件属性全部剥离
		expect(out).not.toMatch(/<script/i);
		expect(out).not.toMatch(/<iframe/i);
		expect(out).not.toMatch(/<object/i);
		expect(out).not.toMatch(/<embed/i);
		expect(out).not.toMatch(/<svg/i);
		expect(out).not.toMatch(/<style/i);
		expect(out).not.toMatch(/\son[a-z]+\s*=/i);
		expect(out).not.toMatch(/javascript:/i);
		expect(out).not.toMatch(/vbscript:/i);
		expect(out).not.toMatch(/data:image\/svg\+xml/i);
		expect(out).not.toMatch(/style=/i);
		expect(out).not.toContain("window.__xss");
		expect(out).not.toContain("display: none");

		// 合法语义内容、安全链接、安全内嵌光栅图与表格合并属性保留
		expect(out).toContain("安全审查报告");
		expect(out).toContain("正文第一段");
		expect(out).toContain('href="https://example.com/docs"');
		expect(out).toContain('rel="noopener noreferrer"');
		expect(out).toContain('target="_blank"');
		expect(out).toContain('src="data:image/png;base64,iVBORw0KGgo="');
		expect(out).toContain('colspan="2"');
		expect(out).toContain("汇总");
	});

	it("marks hit paragraphs by paragraphStart..paragraphEnd and avoids double counting nested blocks", () => {
		const html = [
			"<h1>项目概述</h1>",
			"<p>   </p>", // 空段落不计入段落号
			"<p>第二段描述混合检索策略。</p>",
			"<ul><li><p>第三段位于列表项内部。</p></li></ul>",
			"<p>第四段为结论。</p>",
		].join("");

		const result = sanitizeDocxHtml(html, {
			kind: "docx",
			paragraphStart: 2,
			paragraphEnd: 3,
			excerpt: "第二段描述混合检索策略。",
		});

		expect(result.paragraphCount).toBe(4);
		expect(result.firstMatchParagraph).toBe(2);
		expect(result.html).toContain(
			'<p data-paragraph-index="2" data-citation-hit="true" data-citation-first="true">第二段描述混合检索策略。</p>',
		);
		expect(result.html).toContain(
			'<p data-paragraph-index="3" data-citation-hit="true">第三段位于列表项内部。</p>',
		);
		expect(result.html).toContain(
			'<p data-paragraph-index="4">第四段为结论。</p>',
		);
	});

	it("falls back to excerpt matching when paragraph range exceeds rendered blocks", () => {
		const html =
			"<p>第一段背景介绍。</p><p>关键阈值设置为 0.75 且开启双路门控。</p>";
		const result = sanitizeDocxHtml(html, {
			kind: "docx",
			paragraphStart: 9,
			paragraphEnd: 10,
			excerpt: "关键阈值设置为 0.75 且开启双路门控。",
		});

		expect(result.firstMatchParagraph).toBe(2);
		expect(result.html).toContain(
			'<p data-paragraph-index="2" data-citation-hit="true" data-citation-first="true">关键阈值设置为 0.75 且开启双路门控。</p>',
		);
	});
});

describe("preview-citation: Markdown deterministic heading anchors & sanitization", () => {
	it("同一引用换文后重新定位，清空时移除高亮，恢复文本后再定位", () => {
		const locator = {
			kind: "markdown" as const,
			lineStart: 1,
			lineEnd: 1,
			headingPath: [],
			excerpt: "",
		};
		const attributes = new Map<string, string>();
		const heading = {
			setAttribute: (key: string, value: string) => attributes.set(key, value),
			removeAttribute: (key: string) => attributes.delete(key),
			scrollIntoView: vi.fn(),
		};
		const container = {
			querySelectorAll: () =>
				attributes.has("data-citation-active") ? [heading] : [],
			querySelector: (selector: string) =>
				selector.endsWith("#md-heading-citation") ? heading : null,
		} as unknown as HTMLElement;

		applyMarkdownCitation(container, locator, "# 第一篇");
		applyMarkdownCitation(container, locator, "# 第二篇");
		expect(heading.scrollIntoView).toHaveBeenCalledTimes(2);
		expect(attributes.get("data-citation-active")).toBe("true");
		applyMarkdownCitation(container, locator, "");
		expect(attributes.has("data-citation-active")).toBe(false);
		expect(heading.scrollIntoView).toHaveBeenCalledTimes(2);
		applyMarkdownCitation(container, locator, "# 恢复");
		expect(attributes.get("data-citation-active")).toBe("true");
		expect(heading.scrollIntoView).toHaveBeenCalledTimes(3);
		applyMarkdownCitation(container, null, "# 恢复");
		expect(attributes.has("data-citation-active")).toBe(false);
	});

	const sampleMarkdown = [
		"# 架构设计",
		"",
		"## 概览",
		"第一部分概览内容。",
		"",
		"# 运维手册",
		"",
		"## 概览",
		"第二部分概览内容。",
		"",
		"### **数据库**与 `pgvector` 扩展",
		"启用 pgvector 与 pg_trgm。",
		"",
		"```md",
		"## 代码块内的假标题",
		"```",
	].join("\n");

	it("generates deterministic heading IDs and distinguishes duplicate leaf headings by headingPath", () => {
		const renderAt = (lineStart: number) =>
			renderToStaticMarkup(
				createElement(
					ReactMarkdown,
					{
						rehypePlugins: [
							() =>
								rehypeMarkdownHeadingAnchors({
									kind: "markdown",
									lineStart,
									lineEnd: lineStart,
									headingPath: [],
									excerpt: "",
								}),
							[rehypeSanitize, createMarkdownSanitizeSchema(defaultSchema)],
						],
					},
					sampleMarkdown,
				),
			);
		const html = renderAt(9);
		const first = createMarkdownHeadingId(["架构设计", "概览"]);
		expect(first).toMatch(MARKDOWN_HEADING_ID_REGEX);
		expect(html).toContain(first);
		expect(html).toContain('<h2 id="md-heading-citation">概览</h2>');
		expect(renderAt(12)).toContain(
			'<h3 id="md-heading-citation"><strong>数据库</strong>',
		);
		expect(renderAt(15)).not.toContain(
			'<h2 id="md-heading-citation">代码块内的假标题',
		);
	});

	it("preserves whitelisted deterministic heading IDs through rehype-sanitize while blocking XSS payloads", () => {
		const mdWithAttacks = [
			"# 安装指南",
			"",
			"## 数据库扩展",
			"",
			"[危险链接](javascript:alert(1))",
			"[正常链接](https://example.com)",
			"",
			'<script>alert("xss")</script>',
			'<img src="x" onerror="alert(2)" />',
		].join("\n");

		const schema = createMarkdownSanitizeSchema(defaultSchema);
		const rendered = renderToStaticMarkup(
			createElement(
				ReactMarkdown,
				{
					remarkPlugins: [remarkGfm],
					rehypePlugins: [
						rehypeMarkdownHeadingAnchors,
						[rehypeSanitize, schema],
					],
				},
				mdWithAttacks,
			),
		);

		const expectedH1 = createMarkdownHeadingId(["安装指南"]);
		const expectedH2 = createMarkdownHeadingId(["安装指南", "数据库扩展"]);

		expect(rendered).toContain(`<h1 id="${expectedH1}">安装指南</h1>`);
		expect(rendered).toContain(`<h2 id="${expectedH2}">数据库扩展</h2>`);
		expect(rendered).toContain('href="https://example.com"');
		expect(rendered).not.toMatch(/javascript:/i);
		expect(rendered).not.toMatch(/<script/i);
		expect(rendered).not.toMatch(/onerror=/i);
	});
});

it("大量短行按命中区间分段，保留空行和上下文", () => {
	const before = "a\n".repeat(100000);
	expect(
		buildTextPreviewBlocks(`${before}首行\r\n末行\n剩余`, {
			kind: "text",
			lineStart: 100001,
			lineEnd: 100002,
			excerpt: "",
		}),
	).toEqual({ before, hit: "首行\n末行\n", after: "剩余" });
});
it("按渲染树源行定位下划线标题下包含实体的标题", () => {
	const html = renderToStaticMarkup(
		createElement(
			ReactMarkdown,
			{
				rehypePlugins: [
					() =>
						rehypeMarkdownHeadingAnchors({
							kind: "markdown",
							headingPath: ["部署 &amp; 配置"],
							lineStart: 5,
							lineEnd: 6,
							excerpt: "",
						}),
					[rehypeSanitize, createMarkdownSanitizeSchema(defaultSchema)],
				],
			},
			"手册\n===\n\n## 部署 &amp; 配置\n正文",
		),
	);
	expect(html).toContain('<h2 id="md-heading-citation">部署 &amp; 配置</h2>');
});
describe("preview-citation: PDF, TXT/code lines, and >2MB graceful fallback", () => {
	it("builds PDF #page=N anchor URL and forces iframe remount key when page changes", () => {
		const page3 = buildPdfPreviewTarget("/data/files/n1/content", "n1", {
			kind: "pdf",
			pageStart: 3,
			pageEnd: 4,
			excerpt: "第三页摘录",
		});
		const page7 = buildPdfPreviewTarget("/data/files/n1/content#page=1", "n1", {
			kind: "pdf",
			pageStart: 7,
			pageEnd: 7,
			excerpt: "第七页摘录",
		});
		const plain = buildPdfPreviewTarget("/data/files/n1/content", "n1", null);

		expect(page3).toEqual({
			src: "/data/files/n1/content#page=3",
			frameKey: "n1:pdf:page-3",
			page: 3,
		});
		expect(page7).toEqual({
			src: "/data/files/n1/content#page=7",
			frameKey: "n1:pdf:page-7",
			page: 7,
		});
		expect(page3.frameKey).not.toBe(page7.frameKey);
		expect(plain).toEqual({
			src: "/data/files/n1/content",
			frameKey: "n1:pdf",
			page: null,
		});
	});

	it("splits text/code lines with CRLF normalization and highlights hit line range", () => {
		const text = "line 1\r\nline 2\r\nline 3\nline 4\nline 5";
		const result = buildTextPreviewBlocks(text, {
			kind: "text",
			lineStart: 2,
			lineEnd: 4,
			excerpt: "line 2",
		});

		expect(result).toEqual({
			before: "line 1\n",
			hit: "line 2\nline 3\nline 4\n",
			after: "line 5",
		});
	});

	it("selects oversized-citation fallback for indexed 2MB..20MB text/code files with citation, and preserves standard limits otherwise", () => {
		const textLocator = {
			kind: "text" as const,
			lineStart: 120,
			lineEnd: 130,
			excerpt: "超大日志文件的关键异常堆栈。",
		};

		// <= 2MB：完整预览
		expect(
			resolveTextPreviewMode(MAX_TEXT_PREVIEW_BYTES, "text", textLocator),
		).toBe("full");

		// 2MB..20MB 且携带引用定位：优雅降级展示摘录卡片与下载按钮
		expect(
			resolveTextPreviewMode(MAX_TEXT_PREVIEW_BYTES + 1, "text", textLocator),
		).toBe("oversized-citation");
		expect(
			resolveTextPreviewMode(
				MAX_INDEXED_TEXT_PREVIEW_BYTES,
				"code",
				textLocator,
			),
		).toBe("oversized-citation");

		// 2MB..20MB 但无引用（普通文件/分享预览）：保持原有超限报错
		expect(
			resolveTextPreviewMode(MAX_TEXT_PREVIEW_BYTES + 1, "text", null),
		).toBe("oversized-error");

		// > 20MB（超出索引上限）：超限报错
		expect(
			resolveTextPreviewMode(
				MAX_INDEXED_TEXT_PREVIEW_BYTES + 1,
				"text",
				textLocator,
			),
		).toBe("oversized-error");
	});
});
