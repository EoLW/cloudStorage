import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";

const EMBEDDING_DIM = 1024;

/**
 * 确定性主题词映射：不同主题占用正交向量基维度，确保 E2E 中：
 * - 命中同类文档时余弦相似度接近 1.0；
 * - 跨文档或未命中主题（如 QUANTUM_NO_HIT_XYZ）余弦相似度为 0.0，可稳定触发两级门控短路拒答。
 */
const TOPIC_BUCKETS: ReadonlyArray<{
	dim: number;
	keywords: readonly string[];
}> = [
	{
		dim: 0,
		keywords: ["部署指南", "混合检索", "md_topic", "markdown", "架构概览"],
	},
	{
		dim: 1,
		keywords: [
			"revenuealpha",
			"季度报表",
			"pdf_topic",
			"secondpagebeacon",
			"财务摘要",
		],
	},
	{
		dim: 2,
		keywords: ["审批流程", "安全规范", "docx_topic", "合规核查", "零脚本"],
	},
	{
		dim: 3,
		keywords: ["heartbeat_ok", "运维日志", "txt_topic", "巡检记录", "告警阈值"],
	},
	{
		dim: 4,
		keywords: ["over_2mb_token", "超大日志", "archive_2026", "大文本归档"],
	},
	{
		dim: 5,
		keywords: ["project_orion", "猎户座计划", "子目录机密", "orion里程碑"],
	},
	{
		dim: 6,
		keywords: ["quantum_no_hit_xyz", "不存在的外星暗号"],
	},
];

function buildDeterministicVector(text: string): number[] {
	const vec = new Array<number>(EMBEDDING_DIM).fill(0);
	const lower = text.toLowerCase();
	let matched = 0;

	for (const bucket of TOPIC_BUCKETS) {
		if (bucket.keywords.some((kw) => lower.includes(kw))) {
			vec[bucket.dim] = 1;
			matched += 1;
		}
	}

	if (matched === 0) {
		// 落在独立兜底维度，与上述 0..6 主题完全正交
		vec[7] = 1;
		return vec;
	}

	const norm = Math.sqrt(matched);
	for (const bucket of TOPIC_BUCKETS) {
		if (vec[bucket.dim] === 1) {
			vec[bucket.dim] = Number((1 / norm).toFixed(6));
		}
	}
	return vec;
}

export interface RecordedOpenAiRequest {
	id: number;
	path: string;
	method: string;
	model: string;
	stream: boolean;
	body: Record<string, unknown>;
	aborted: boolean;
	receivedAt: number;
}

export type StubChatScript =
	| {
			mode: "normal";
			/** 自定义完整文本；不传则根据上下文中的文档编号自动生成含 [1] 与越界 [99] 的回答 */
			content?: string;
			chunkDelayMs?: number;
			chunkSize?: number;
	  }
	| {
			mode: "slow";
			/** 缓慢流式输出的片段数组 */
			chunks: string[];
			chunkDelayMs: number;
	  }
	| {
			mode: "refused";
			/** 拒答正文（桩会自动在开头拆片输出 `[REFUSED] `） */
			reason?: string;
			chunkDelayMs?: number;
	  };

function extractDocumentCountFromMessages(
	messages: ReadonlyArray<{ role?: string; content?: string }>,
): number {
	let maxIdx = 0;
	for (const msg of messages) {
		if (typeof msg.content !== "string") continue;
		const matches = msg.content.matchAll(/<document\s+index="(\d+)"/g);
		for (const m of matches) {
			const idx = Number.parseInt(m[1] ?? "0", 10);
			if (idx > maxIdx) maxIdx = idx;
		}
	}
	return maxIdx;
}

function isRewriteRequest(
	messages: ReadonlyArray<{ role?: string; content?: string }>,
): boolean {
	const system = messages.find((m) => m.role === "system")?.content ?? "";
	return system.includes("改写") || system.toLowerCase().includes("rewrite");
}

function buildRewriteResponse(
	messages: ReadonlyArray<{ role?: string; content?: string }>,
): string {
	const full = messages.map((m) => m.content ?? "").join("\n");
	if (full.includes("PROJECT_ORION") || full.includes("猎户座")) {
		return "PROJECT_ORION 猎户座计划核心指标与里程碑";
	}
	if (full.includes("部署指南") || full.includes("混合检索")) {
		return "部署指南中的混合检索配置要求";
	}
	return "文档核心内容摘要";
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
			} catch (error) {
				reject(error);
			}
		});
		req.on("error", reject);
	});
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (ms <= 0) return Promise.resolve(!signal?.aborted);
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function splitIntoChunks(text: string, chunkSize: number): string[] {
	const result: string[] = [];
	for (let i = 0; i < text.length; i += chunkSize) {
		result.push(text.slice(i, i + chunkSize));
	}
	return result.length > 0 ? result : [""];
}

export class OpenAiStubServer {
	private server: Server;
	private _port = 0;
	private nextRequestId = 1;
	private _requests: RecordedOpenAiRequest[] = [];
	private defaultChatScript: StubChatScript = { mode: "normal" };
	private queuedChatScripts: StubChatScript[] = [];
	private failNextEmbeddingStatus: number | null = null;
	private failNextEmbeddingMatch: string | null = null;

	private constructor() {
		this.server = createServer((req, res) => {
			void this.handleRequest(req, res);
		});
	}

	static async start(): Promise<OpenAiStubServer> {
		const stub = new OpenAiStubServer();
		await new Promise<void>((resolve, reject) => {
			stub.server.once("error", reject);
			stub.server.listen(0, "127.0.0.1", () => {
				stub.server.off("error", reject);
				const addr = stub.server.address();
				if (!addr || typeof addr === "string") {
					reject(new Error("无法获取 OpenAiStubServer 监听端口"));
					return;
				}
				stub._port = addr.port;
				resolve();
			});
		});
		return stub;
	}

	get port(): number {
		return this._port;
	}

	get baseUrl(): string {
		return `http://127.0.0.1:${this._port}/v1`;
	}

	get requests(): readonly RecordedOpenAiRequest[] {
		return this._requests;
	}

	get chatRequests(): RecordedOpenAiRequest[] {
		return this._requests.filter((r) => r.path.endsWith("/chat/completions"));
	}

	get embeddingRequests(): RecordedOpenAiRequest[] {
		return this._requests.filter((r) => r.path.endsWith("/embeddings"));
	}

	clearRequests(): void {
		this._requests = [];
	}

	setDefaultChatScript(script: StubChatScript): void {
		this.defaultChatScript = script;
	}

	enqueueChatScript(script: StubChatScript): void {
		this.queuedChatScripts.push(script);
	}

	/**
	 * 让下一次匹配的 `/v1/embeddings` 请求返回指定 HTTP 状态码（默认 400 不重试，立刻进入 failed 状态）。
	 */
	failNextEmbedding(options?: { status?: number; matchText?: string }): void {
		this.failNextEmbeddingStatus = options?.status ?? 400;
		this.failNextEmbeddingMatch = options?.matchText ?? null;
	}

	reset(): void {
		this._requests = [];
		this.defaultChatScript = { mode: "normal" };
		this.queuedChatScripts = [];
		this.failNextEmbeddingStatus = null;
		this.failNextEmbeddingMatch = null;
	}

	async close(): Promise<void> {
		await new Promise<void>((resolve) => {
			this.server.close(() => resolve());
		});
	}

	private nextChatScript(): StubChatScript {
		return this.queuedChatScripts.shift() ?? this.defaultChatScript;
	}

	private async handleRequest(
		req: IncomingMessage,
		res: ServerResponse,
	): Promise<void> {
		const url = new URL(req.url ?? "/", `http://127.0.0.1:${this._port}`);
		const path = url.pathname;
		const method = req.method ?? "GET";

		if (method !== "POST") {
			res.writeHead(404, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Not Found" } }));
			return;
		}

		let body: Record<string, unknown>;
		try {
			body = await readJsonBody(req);
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Invalid JSON" } }));
			return;
		}

		const recorded: RecordedOpenAiRequest = {
			id: this.nextRequestId++,
			path,
			method,
			model: typeof body.model === "string" ? body.model : "",
			stream: Boolean(body.stream),
			body,
			aborted: false,
			receivedAt: Date.now(),
		};
		this._requests.push(recorded);

		if (path.endsWith("/embeddings")) {
			this.handleEmbeddings(body, res);
			return;
		}

		if (path.endsWith("/chat/completions")) {
			await this.handleChatCompletions(req, body, res, recorded);
			return;
		}

		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: { message: `Unknown path: ${path}` } }));
	}

	private handleEmbeddings(
		body: Record<string, unknown>,
		res: ServerResponse,
	): void {
		const rawInput = body.input;
		const inputs = Array.isArray(rawInput)
			? rawInput.map((item) => String(item))
			: typeof rawInput === "string"
				? [rawInput]
				: [""];

		if (this.failNextEmbeddingStatus !== null) {
			const matchText = this.failNextEmbeddingMatch;
			const shouldFail =
				!matchText || inputs.some((item) => item.includes(matchText));
			if (shouldFail) {
				const status = this.failNextEmbeddingStatus;
				this.failNextEmbeddingStatus = null;
				this.failNextEmbeddingMatch = null;
				res.writeHead(status, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						error: { message: "模拟上游向量化服务临时拒绝请求" },
					}),
				);
				return;
			}
		}

		const data = inputs.map((text, index) => ({
			object: "embedding",
			index,
			embedding: buildDeterministicVector(text),
		}));

		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(
			JSON.stringify({
				object: "list",
				model: typeof body.model === "string" ? body.model : "e2e-embed-1024",
				data,
				usage: {
					prompt_tokens: inputs.length * 8,
					total_tokens: inputs.length * 8,
				},
			}),
		);
	}

	private async handleChatCompletions(
		req: IncomingMessage,
		body: Record<string, unknown>,
		res: ServerResponse,
		recorded: RecordedOpenAiRequest,
	): Promise<void> {
		const model =
			typeof body.model === "string" && body.model ? body.model : "e2e-chat";
		const messages = Array.isArray(body.messages)
			? (body.messages as Array<{ role?: string; content?: string }>)
			: [];

		// 非流式请求：连通探活或查询改写
		if (!body.stream) {
			const content = isRewriteRequest(messages)
				? buildRewriteResponse(messages)
				: "pong";
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					id: `chatcmpl-e2e-${recorded.id}`,
					object: "chat.completion",
					model,
					choices: [
						{
							index: 0,
							message: { role: "assistant", content },
							finish_reason: "stop",
						},
					],
					usage: {
						prompt_tokens: 16,
						completion_tokens: 8,
						total_tokens: 24,
					},
				}),
			);
			return;
		}

		// 流式 SSE 响应
		const script = this.nextChatScript();
		const abortController = new AbortController();
		const onClose = () => {
			recorded.aborted = true;
			abortController.abort();
		};
		req.on("close", onClose);
		res.on("close", onClose);

		res.writeHead(200, {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
		});

		let chunks: string[];
		let delayMs: number;

		if (script.mode === "refused") {
			const reason =
				script.reason ??
				"当前检索到的文档内容不足以回答该问题，请补充相关资料后再试。";
			// 刻意拆片发送 `[REFUSED]`，验证前 16 字符缓冲去闪烁
			chunks = ["[REF", "USED]", " ", ...splitIntoChunks(reason, 8)];
			delayMs = script.chunkDelayMs ?? 15;
		} else if (script.mode === "slow") {
			chunks = script.chunks;
			delayMs = script.chunkDelayMs;
		} else {
			const docCount = extractDocumentCountFromMessages(messages);
			const citationSuffix =
				docCount >= 1 ? " [1]（同时附带越界幻觉角标 [99] 验证降级）。" : "。";
			const text =
				script.content ?? `根据已检索到的文档片段整理如下结论${citationSuffix}`;
			chunks = splitIntoChunks(text, script.chunkSize ?? 12);
			delayMs = script.chunkDelayMs ?? 10;
		}

		try {
			for (const chunk of chunks) {
				if (abortController.signal.aborted || res.writableEnded) {
					return;
				}
				const payload = {
					id: `chatcmpl-stream-${recorded.id}`,
					object: "chat.completion.chunk",
					model,
					choices: [
						{ index: 0, delta: { content: chunk }, finish_reason: null },
					],
				};
				res.write(`data: ${JSON.stringify(payload)}\n\n`);
				const ok = await sleep(delayMs, abortController.signal);
				if (!ok) {
					return;
				}
			}

			if (!abortController.signal.aborted && !res.writableEnded) {
				res.write(
					`data: ${JSON.stringify({
						id: `chatcmpl-stream-${recorded.id}`,
						object: "chat.completion.chunk",
						model,
						choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
						usage: {
							prompt_tokens: 64,
							completion_tokens: 32,
							total_tokens: 96,
						},
					})}\n\n`,
				);
				res.write("data: [DONE]\n\n");
				res.end();
			}
		} finally {
			req.off("close", onClose);
			res.off("close", onClose);
		}
	}
}

export async function createOpenAiStubServer(): Promise<OpenAiStubServer> {
	return await OpenAiStubServer.start();
}
