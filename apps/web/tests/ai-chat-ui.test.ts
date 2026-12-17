import { describe, expect, it } from "vitest";

import {
	formatCitationLocator,
	formatCitationTooltip,
	parseCitationSegments,
} from "../src/lib/ai-chat-citations";
import {
	consumeSseStream,
	createSseEventParser,
	parseAiChatErrorResponse,
} from "../src/lib/ai-chat-sse";
import {
	aiDrawerCoordinatorReducer,
	canSubmitAiQuestion,
	formatScopeLabel,
	INITIAL_AI_DRAWER_STATE,
	WORKSPACE_SCOPE,
} from "../src/lib/ai-drawer-state";
import type { AiChatCitation, AiChatSseEvent } from "../src/lib/api-types";

const SAMPLE_CITATIONS: AiChatCitation[] = [
	{
		index: 1,
		chunkId: "chunk-1",
		nodeId: "node-pdf",
		nodeName: "架构方案.pdf",
		mimeType: "application/pdf",
		extension: "pdf",
		size: 120_000,
		score: 0.92,
		locator: {
			kind: "pdf",
			pageStart: 3,
			pageEnd: 4,
			excerpt: "系统采用两级门控混合检索策略。",
		},
		used: true,
	},
	{
		index: 2,
		chunkId: "chunk-2",
		nodeId: "node-md",
		nodeName: "部署指南.md",
		mimeType: "text/markdown",
		extension: "md",
		size: 4096,
		score: 0.85,
		locator: {
			kind: "markdown",
			headingPath: ["安装", "数据库扩展"],
			lineStart: 12,
			lineEnd: 20,
			excerpt: "启用 pgvector 与 pg_trgm 扩展。",
		},
		used: true,
	},
];

describe("ai-chat-sse", () => {
	it("传输提前结束时保留已接收文本并报告异常", async () => {
		const text: string[] = [];
		await expect(
			consumeSseStream(
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(
							new TextEncoder().encode(
								'event: delta\ndata: {"text":"部分回答"}\n\n',
							),
						);
						controller.close();
					},
				}),
				(event) => {
					if (event.type === "delta") text.push(event.text);
				},
				true,
			),
		).rejects.toThrow("连接已中断");
		expect(text).toEqual(["部分回答"]);
	});
	it("parses chunked SSE frames, ignores keepalive comments, and supports CRLF", () => {
		const parser = createSseEventParser();
		const events: AiChatSseEvent[] = [];

		events.push(
			...parser.push(': ping\r\n\r\nevent: status\r\ndata: {"type":"sta'),
		);
		expect(events).toHaveLength(0);

		events.push(
			...parser.push(
				'tus","stage":"retrieving","message":"正在检索文档"}\r\n\r\n',
			),
		);
		expect(events).toEqual([
			{ type: "status", stage: "retrieving", message: "正在检索文档" },
		]);

		events.push(
			...parser.push(
				'event: delta\ndata: {"type":"delta","text":"第一段"}\n\n' +
					": ping\n\n" +
					'event: delta\ndata: {"type":"delta","text":"第二段"}\n\n',
			),
		);
		expect(events).toHaveLength(3);
		expect(events[1]).toEqual({ type: "delta", text: "第一段" });
		expect(events[2]).toEqual({ type: "delta", text: "第二段" });
	});

	it("consumes ReadableStream across multi-byte UTF-8 boundaries and flushes trailing frame", async () => {
		const encoder = new TextEncoder();
		const fullPayload = [
			'event: session\ndata: {"type":"session","created":true,"session":{"id":"s1","title":"测试","scopeType":"workspace","scopeNodeId":null,"scopeNodeName":null,"readOnly":false,"readOnlyReason":null,"messageCount":1,"createdAt":"2026-12-16T00:00:00Z","updatedAt":"2026-12-16T00:00:00Z"}}\n\n',
			'event: delta\ndata: {"type":"delta","text":"中文流式输出[1]"}\n\n',
			'event: done\ndata: {"type":"done","sessionId":"s1","messageId":"m1","status":"completed","content":"中文流式输出[1]","citations":[],"model":"gpt-test","usage":null}',
		].join("");
		const bytes = encoder.encode(fullPayload);

		// 按 7 字节切块，刻意打断 UTF-8 汉字与帧边界
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (let offset = 0; offset < bytes.length; offset += 7) {
					controller.enqueue(bytes.slice(offset, offset + 7));
				}
				controller.close();
			},
		});

		const received: AiChatSseEvent[] = [];
		await consumeSseStream(stream, (event) => received.push(event));

		expect(received.map((e) => e.type)).toEqual(["session", "delta", "done"]);
		expect(received[1]).toEqual({ type: "delta", text: "中文流式输出[1]" });
	});

	it("ignores malformed JSON and unknown event types without throwing", () => {
		const parser = createSseEventParser();
		const events = parser.push(
			"event: delta\ndata: {broken-json\n\n" +
				'event: unknown\ndata: {"type":"unknown","foo":1}\n\n' +
				'event: error\ndata: {"type":"error","code":"UPSTREAM_FAIL","message":"上游超时"}\n\n',
		);
		expect(events).toEqual([
			{ type: "error", code: "UPSTREAM_FAIL", message: "上游超时" },
		]);
	});

	it("parses pre-flight HTTP 409 SESSION_READ_ONLY error responses", async () => {
		const response = new Response(
			JSON.stringify({
				error: "SESSION_READ_ONLY",
				message: "目标文件夹已移入回收站，会话已锁定为只读",
				readOnly: true,
			}),
			{ status: 409, headers: { "Content-Type": "application/json" } },
		);

		const parsed = await parseAiChatErrorResponse(response);
		expect(parsed).toEqual({
			status: 409,
			code: "SESSION_READ_ONLY",
			message: "目标文件夹已移入回收站，会话已锁定为只读",
			readOnly: true,
		});
	});
});

describe("ai-chat-citations", () => {
	it("renders valid [n] markers as citation segments and downgrades out-of-bounds markers to plain text", () => {
		const segments = parseCitationSegments(
			"根据方案[1]，需要启用扩展[2]。幻觉编号[0]与[3]和[99]应保留原文。",
			SAMPLE_CITATIONS,
		);

		expect(segments).toEqual([
			{ type: "text", text: "根据方案" },
			{ type: "citation", index: 1, citation: SAMPLE_CITATIONS[0] },
			{ type: "text", text: "，需要启用扩展" },
			{ type: "citation", index: 2, citation: SAMPLE_CITATIONS[1] },
			{
				type: "text",
				text: "。幻觉编号[0]与[3]和[99]应保留原文。",
			},
		]);
	});

	it("degrades all markers to plain text when citations array is empty", () => {
		expect(parseCitationSegments("参考[1]和[2]", [])).toEqual([
			{ type: "text", text: "参考[1]和[2]" },
		]);
	});

	it("formats locators for all four supported document kinds", () => {
		expect(
			formatCitationLocator({
				kind: "pdf",
				pageStart: 5,
				pageEnd: 5,
				excerpt: "a",
			}),
		).toBe("第 5 页");
		expect(
			formatCitationLocator({
				kind: "pdf",
				pageStart: 3,
				pageEnd: 4,
				excerpt: "a",
			}),
		).toBe("第 3–4 页");
		expect(
			formatCitationLocator({
				kind: "markdown",
				headingPath: ["第一章", "概览"],
				lineStart: 10,
				lineEnd: 15,
				excerpt: "b",
			}),
		).toBe("第一章 / 概览 · 第 10–15 行");
		expect(
			formatCitationLocator({
				kind: "docx",
				paragraphStart: 7,
				paragraphEnd: 9,
				excerpt: "c",
			}),
		).toBe("第 7–9 段");
		expect(
			formatCitationLocator({
				kind: "text",
				lineStart: 42,
				lineEnd: 42,
				excerpt: "d",
			}),
		).toBe("第 42 行");
	});

	it("formats tooltip with file name, locator, and excerpt", () => {
		const first = SAMPLE_CITATIONS[0];
		expect(first).toBeDefined();
		if (!first) return;
		const tip = formatCitationTooltip(first);
		expect(tip).toContain("[1] 架构方案.pdf（第 3–4 页）");
		expect(tip).toContain("系统采用两级门控混合检索策略。");
	});
});

describe("ai-drawer-state", () => {
	it("enforces mutual exclusion between AI chat drawer and file details drawer", () => {
		let state = INITIAL_AI_DRAWER_STATE;

		state = aiDrawerCoordinatorReducer(state, {
			type: "open-details",
			nodeId: "node-1",
		});
		expect(state.rightDrawer).toEqual({ kind: "details", nodeId: "node-1" });

		// 打开 AI 抽屉自动关闭文件详情抽屉
		state = aiDrawerCoordinatorReducer(state, { type: "open-ai" });
		expect(state.rightDrawer).toEqual({ kind: "ai-chat" });

		// 再次打开文件详情抽屉自动关闭 AI 抽屉
		state = aiDrawerCoordinatorReducer(state, {
			type: "open-details",
			nodeId: "node-2",
		});
		expect(state.rightDrawer).toEqual({ kind: "details", nodeId: "node-2" });

		// 关闭 AI 抽屉不会误关文件详情抽屉
		state = aiDrawerCoordinatorReducer(state, { type: "close-ai" });
		expect(state.rightDrawer).toEqual({ kind: "details", nodeId: "node-2" });
	});

	it("opens AI drawer bound to target scope and resets to new session draft on ask-in-scope", () => {
		let state = aiDrawerCoordinatorReducer(INITIAL_AI_DRAWER_STATE, {
			type: "select-session",
			sessionId: "existing-session",
		});
		state = aiDrawerCoordinatorReducer(state, {
			type: "open-details",
			nodeId: "folder-1",
		});

		state = aiDrawerCoordinatorReducer(state, {
			type: "ask-in-scope",
			scope: {
				scopeType: "folder",
				scopeNodeId: "folder-1",
				scopeNodeName: "研发文档",
			},
		});

		expect(state.rightDrawer).toEqual({ kind: "ai-chat" });
		expect(state.activeSessionId).toBeNull();
		expect(state.draftScope).toEqual({
			scopeType: "folder",
			scopeNodeId: "folder-1",
			scopeNodeName: "研发文档",
		});
	});

	it("resets activeSessionId when the active session is deleted", () => {
		let state = aiDrawerCoordinatorReducer(INITIAL_AI_DRAWER_STATE, {
			type: "select-session",
			sessionId: "s-1",
		});
		state = aiDrawerCoordinatorReducer(state, {
			type: "session-deleted",
			sessionId: "s-2",
		});
		expect(state.activeSessionId).toBe("s-1");

		state = aiDrawerCoordinatorReducer(state, {
			type: "session-deleted",
			sessionId: "s-1",
		});
		expect(state.activeSessionId).toBeNull();
	});

	it("formats scope labels and validates question submission guards", () => {
		expect(formatScopeLabel(WORKSPACE_SCOPE)).toBe("全文件空间");
		expect(
			formatScopeLabel({ scopeType: "folder", scopeNodeName: "财务报表" }),
		).toBe("文件夹：财务报表");
		expect(
			formatScopeLabel({ scopeType: "file", scopeNodeName: "合同.pdf" }),
		).toBe("文件：合同.pdf");

		expect(
			canSubmitAiQuestion({
				available: true,
				readOnly: false,
				streaming: false,
				question: "  总结重点  ",
			}),
		).toBe(true);
		expect(
			canSubmitAiQuestion({
				available: true,
				readOnly: true,
				streaming: false,
				question: "继续追问",
			}),
		).toBe(false);
		expect(
			canSubmitAiQuestion({
				available: false,
				readOnly: false,
				streaming: false,
				question: "未启用",
			}),
		).toBe(false);
		expect(
			canSubmitAiQuestion({
				available: true,
				readOnly: false,
				streaming: true,
				question: "生成中",
			}),
		).toBe(false);
	});
});
