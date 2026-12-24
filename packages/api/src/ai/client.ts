import { AI_ERROR_CODES, AiError, isAiError } from "./errors";
import type {
	AiChatCompletionRequest,
	AiChatCompletionResponse,
	AiChatStreamEvent,
	AiEmbeddingsRequest,
	AiEmbeddingsResponse,
	AiTokenUsage,
	FetchLike,
	SleepFn,
} from "./types";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;
const BASE_RETRY_DELAY_MS = 400;
const MAX_RETRY_DELAY_MS = 10_000;
const EMBEDDING_DIMENSIONS_400_MESSAGE =
	"上游向量化接口返回 HTTP 400（已附带 dimensions 参数）；若该模型不支持 dimensions，请在 AI 设置中关闭「请求体附带 dimensions 参数」后重试。";

export type OpenAiCompatibleClientDeps = {
	fetch?: FetchLike;
	sleep?: SleepFn;
};

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消"));
	}
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * 校验并规范化 OpenAI 兼容接口地址，允许公网与本机/内网地址。
 */
export function normalizeBaseUrl(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new AiError(AI_ERROR_CODES.BAD_REQUEST, "请填写模型接口地址");
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"模型接口地址格式不正确，请使用 http:// 或 https:// 开头",
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"模型接口地址仅支持 http:// 或 https:// 协议",
		);
	}
	return trimmed.replace(/\/+$/, "");
}

function buildEndpoint(baseUrl: string, suffix: string): string {
	const normalized = normalizeBaseUrl(baseUrl);
	if (normalized.endsWith(suffix)) {
		return normalized;
	}
	return `${normalized}${suffix}`;
}

function extractUsage(raw: unknown): AiTokenUsage | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const record = raw as Record<string, unknown>;
	const promptTokens =
		typeof record.prompt_tokens === "number" &&
		Number.isFinite(record.prompt_tokens)
			? record.prompt_tokens
			: undefined;
	const completionTokens =
		typeof record.completion_tokens === "number" &&
		Number.isFinite(record.completion_tokens)
			? record.completion_tokens
			: undefined;
	const totalTokens =
		typeof record.total_tokens === "number" &&
		Number.isFinite(record.total_tokens)
			? record.total_tokens
			: undefined;

	if (
		promptTokens === undefined &&
		completionTokens === undefined &&
		totalTokens === undefined
	) {
		return undefined;
	}
	const prompt = promptTokens ?? 0;
	const completion = completionTokens ?? 0;
	const total = totalTokens ?? prompt + completion;
	return {
		promptTokens: prompt,
		completionTokens: completion,
		totalTokens: total,
	};
}

async function readErrorMessage(response: Response): Promise<string> {
	const fallback = `上游模型接口返回 HTTP ${response.status}`;
	try {
		const text = await response.text();
		if (!text.trim()) return fallback;
		try {
			const json = JSON.parse(text) as {
				error?: { message?: string } | string;
				message?: string;
			};
			if (typeof json.error === "string" && json.error.trim()) {
				return json.error.trim().slice(0, 300);
			}
			if (
				json.error &&
				typeof json.error === "object" &&
				typeof json.error.message === "string" &&
				json.error.message.trim()
			) {
				return json.error.message.trim().slice(0, 300);
			}
			if (typeof json.message === "string" && json.message.trim()) {
				return json.message.trim().slice(0, 300);
			}
		} catch {
			// 非 JSON 错误体直接截断返回
		}
		return text.trim().slice(0, 300);
	} catch {
		return fallback;
	}
}

function parseRetryAfterMs(response: Response): number | null {
	const raw = response.headers.get("retry-after");
	if (!raw) return null;
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
	}
	const dateMs = Date.parse(raw);
	if (Number.isFinite(dateMs)) {
		return Math.min(Math.max(0, dateMs - Date.now()), MAX_RETRY_DELAY_MS);
	}
	return null;
}

function isRetryableStatus(status: number): boolean {
	return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

function createAttemptSignal(
	timeoutMs: number,
	externalSignal?: AbortSignal,
): {
	signal: AbortSignal;
	isTimedOut: () => boolean;
	clearTimer: () => void;
	cleanup: () => void;
} {
	const controller = new AbortController();
	let timedOut = false;

	const onExternalAbort = () => {
		controller.abort(externalSignal?.reason);
	};

	if (externalSignal) {
		if (externalSignal.aborted) {
			controller.abort(externalSignal.reason);
		} else {
			externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}

	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error("timeout"));
	}, timeoutMs);

	return {
		signal: controller.signal,
		isTimedOut: () => timedOut,
		clearTimer: () => {
			clearTimeout(timer);
		},
		cleanup: () => {
			clearTimeout(timer);
			externalSignal?.removeEventListener("abort", onExternalAbort);
		},
	};
}

function buildHeaders(apiKey: string): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (apiKey.trim()) {
		headers.Authorization = `Bearer ${apiKey.trim()}`;
	}
	return headers;
}

async function fetchWithRetry(
	deps: Required<OpenAiCompatibleClientDeps>,
	url: string,
	init: Omit<RequestInit, "signal">,
	options: {
		timeoutMs: number;
		maxRetries: number;
		signal?: AbortSignal;
		keepSignalAfterResponse?: boolean;
	},
): Promise<{
	response: Response;
	latencyMs: number;
	cleanupSignal: () => void;
}> {
	const { timeoutMs, maxRetries, signal: externalSignal } = options;
	const start = Date.now();

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (externalSignal?.aborted) {
			throw new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消");
		}

		const attemptSignal = createAttemptSignal(timeoutMs, externalSignal);
		try {
			const response = await deps.fetch(url, {
				...init,
				signal: attemptSignal.signal,
			});

			if (response.ok) {
				if (options.keepSignalAfterResponse) {
					attemptSignal.clearTimer();
				} else {
					attemptSignal.cleanup();
				}
				return {
					response,
					latencyMs: Math.max(0, Date.now() - start),
					cleanupSignal: attemptSignal.cleanup,
				};
			}

			attemptSignal.cleanup();

			const detail = await readErrorMessage(response);
			const retryable = isRetryableStatus(response.status);
			if (retryable && attempt < maxRetries) {
				const retryAfter = parseRetryAfterMs(response);
				const delayMs =
					retryAfter ??
					Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS);
				await deps.sleep(delayMs, externalSignal);
				continue;
			}

			if (response.status === 429) {
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_RATE_LIMITED,
					`上游模型接口限流（429）：${detail}`,
					{ statusCode: 429 },
				);
			}

			throw new AiError(
				AI_ERROR_CODES.AI_UPSTREAM_ERROR,
				`上游模型接口错误（HTTP ${response.status}）：${detail}`,
				{ statusCode: response.status },
			);
		} catch (error) {
			const timedOut = attemptSignal.isTimedOut();
			attemptSignal.cleanup();

			if (isAiError(error)) {
				throw error;
			}

			if (externalSignal?.aborted && !timedOut) {
				throw new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消", {
					cause: error,
				});
			}

			if (timedOut) {
				if (attempt < maxRetries) {
					const delayMs = Math.min(
						BASE_RETRY_DELAY_MS * 2 ** attempt,
						MAX_RETRY_DELAY_MS,
					);
					await deps.sleep(delayMs, externalSignal);
					continue;
				}
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_TIMEOUT,
					`连接上游模型接口超时（>${timeoutMs}ms）`,
					{ cause: error },
				);
			}

			if (attempt < maxRetries) {
				const delayMs = Math.min(
					BASE_RETRY_DELAY_MS * 2 ** attempt,
					MAX_RETRY_DELAY_MS,
				);
				await deps.sleep(delayMs, externalSignal);
				continue;
			}

			const message =
				error instanceof Error && error.message
					? error.message
					: "网络请求失败";
			throw new AiError(
				AI_ERROR_CODES.AI_UPSTREAM_ERROR,
				`无法连接上游模型接口：${message}`,
				{ cause: error },
			);
		}
	}

	throw new AiError(AI_ERROR_CODES.AI_UPSTREAM_ERROR, "上游模型请求失败");
}

export type OpenAiCompatibleClient = {
	chatCompletion(
		request: AiChatCompletionRequest,
	): Promise<AiChatCompletionResponse>;
	chatCompletionStream(
		request: AiChatCompletionRequest,
	): AsyncGenerator<AiChatStreamEvent, void, unknown>;
	createEmbeddings(request: AiEmbeddingsRequest): Promise<AiEmbeddingsResponse>;
};

export function createOpenAiCompatibleClient(
	deps: OpenAiCompatibleClientDeps = {},
): OpenAiCompatibleClient {
	const resolvedDeps: Required<OpenAiCompatibleClientDeps> = {
		fetch: deps.fetch ?? ((input, init) => globalThis.fetch(input, init)),
		sleep: deps.sleep ?? defaultSleep,
	};

	return {
		async chatCompletion(
			request: AiChatCompletionRequest,
		): Promise<AiChatCompletionResponse> {
			const url = buildEndpoint(request.baseUrl, "/chat/completions");
			const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const maxRetries = request.maxRetries ?? DEFAULT_MAX_RETRIES;

			const body: Record<string, unknown> = {
				model: request.model,
				messages: request.messages,
				stream: false,
			};
			if (request.temperature !== undefined) {
				body.temperature = request.temperature;
			}
			if (request.maxTokens !== undefined) {
				body.max_tokens = request.maxTokens;
			}

			const { response, latencyMs } = await fetchWithRetry(
				resolvedDeps,
				url,
				{
					method: "POST",
					headers: buildHeaders(request.apiKey),
					body: JSON.stringify(body),
				},
				{ timeoutMs, maxRetries, signal: request.signal },
			);

			let payload: {
				model?: string;
				choices?: Array<{ message?: { content?: string | null } }>;
				usage?: unknown;
			};
			try {
				payload = (await response.json()) as typeof payload;
			} catch (error) {
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_ERROR,
					"对话模型响应不是合法 JSON",
					{ cause: error },
				);
			}

			const choice = payload.choices?.[0];
			const content = choice?.message?.content;
			if (typeof content !== "string") {
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_ERROR,
					"对话模型响应缺少有效文本内容（choices[0].message.content）",
				);
			}

			return {
				content,
				model:
					typeof payload.model === "string" && payload.model.trim()
						? payload.model
						: request.model,
				usage: extractUsage(payload.usage),
				latencyMs,
			};
		},

		async *chatCompletionStream(
			request: AiChatCompletionRequest,
		): AsyncGenerator<AiChatStreamEvent, void, unknown> {
			const url = buildEndpoint(request.baseUrl, "/chat/completions");
			const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const maxRetries = request.maxRetries ?? DEFAULT_MAX_RETRIES;
			const start = Date.now();

			const body: Record<string, unknown> = {
				model: request.model,
				messages: request.messages,
				stream: true,
				stream_options: { include_usage: true },
			};
			if (request.temperature !== undefined) {
				body.temperature = request.temperature;
			}
			if (request.maxTokens !== undefined) {
				body.max_tokens = request.maxTokens;
			}

			const { response, cleanupSignal } = await fetchWithRetry(
				resolvedDeps,
				url,
				{
					method: "POST",
					headers: buildHeaders(request.apiKey),
					body: JSON.stringify(body),
				},
				{
					timeoutMs,
					maxRetries,
					signal: request.signal,
					keepSignalAfterResponse: true,
				},
			);

			if (!response.body) {
				cleanupSignal();
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_ERROR,
					"对话模型流式响应缺少可读数据流",
				);
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			let resolvedModel = request.model;
			let usage: AiTokenUsage | undefined;

			const onAbort = () => {
				void reader.cancel().catch(() => undefined);
			};
			if (request.signal) {
				if (request.signal.aborted) {
					await reader.cancel().catch(() => undefined);
					cleanupSignal();
					reader.releaseLock();
					throw new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消");
				}
				request.signal.addEventListener("abort", onAbort, { once: true });
			}

			let completed = false;
			try {
				while (true) {
					if (request.signal?.aborted) {
						await reader.cancel().catch(() => undefined);
						throw new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消");
					}

					const { done, value } = await reader.read();
					if (request.signal?.aborted)
						throw new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消");
					if (done) {
						if (!completed && buffer.trim() !== "data: [DONE]")
							throw new AiError(
								AI_ERROR_CODES.AI_UPSTREAM_ERROR,
								"模型连接提前结束，回答可能不完整，请手动重试",
							);
						break;
					}

					buffer += decoder.decode(value, { stream: true });
					const lines = buffer.split(/\r?\n/);
					buffer = lines.pop() ?? "";

					for (const line of lines) {
						const trimmed = line.trim();
						if (!trimmed?.startsWith("data:")) continue;
						const data = trimmed.slice(5).trim();
						if (data === "[DONE]") {
							completed = true;
							break;
						}
						if (!data) continue;

						let chunk: {
							model?: string;
							choices?: Array<{
								finish_reason?: string | null;
								delta?: { content?: string | null };
							}>;
							usage?: unknown;
						};
						try {
							chunk = JSON.parse(data) as typeof chunk;
						} catch {
							continue;
						}

						if (typeof chunk.model === "string" && chunk.model.trim()) {
							resolvedModel = chunk.model;
						}
						const parsedUsage = extractUsage(chunk.usage);
						if (parsedUsage) {
							usage = parsedUsage;
						}
						if (chunk.choices?.[0]?.finish_reason) completed = true;
						const deltaText = chunk.choices?.[0]?.delta?.content;
						if (typeof deltaText === "string" && deltaText.length > 0) {
							yield { type: "delta", text: deltaText };
						}
					}
				}
			} catch (error) {
				if (request.signal?.aborted && !isAiError(error)) {
					throw new AiError(AI_ERROR_CODES.AI_ABORTED, "请求已取消", {
						cause: error,
					});
				}
				throw error;
			} finally {
				request.signal?.removeEventListener("abort", onAbort);
				cleanupSignal();
				reader.releaseLock();
			}

			yield {
				type: "done",
				model: resolvedModel,
				usage,
				latencyMs: Math.max(0, Date.now() - start),
			};
		},

		async createEmbeddings(
			request: AiEmbeddingsRequest,
		): Promise<AiEmbeddingsResponse> {
			const url = buildEndpoint(request.baseUrl, "/embeddings");
			const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
			const maxRetries = request.maxRetries ?? DEFAULT_MAX_RETRIES;

			const body: Record<string, unknown> = {
				model: request.model,
				input: request.input,
				encoding_format: "float",
			};
			const sentDimensions =
				typeof request.dimensions === "number" &&
				Number.isFinite(request.dimensions) &&
				request.dimensions > 0;
			if (sentDimensions) {
				body.dimensions = request.dimensions;
			}

			let fetchResult: Awaited<ReturnType<typeof fetchWithRetry>>;
			try {
				fetchResult = await fetchWithRetry(
					resolvedDeps,
					url,
					{
						method: "POST",
						headers: buildHeaders(request.apiKey),
						body: JSON.stringify(body),
					},
					{ timeoutMs, maxRetries, signal: request.signal },
				);
			} catch (error) {
				if (
					sentDimensions &&
					isAiError(error) &&
					error.code === AI_ERROR_CODES.AI_UPSTREAM_ERROR &&
					error.statusCode === 400
				) {
					// 不透传上游原始响应正文与 cause，避免把长报错或潜在密钥暴露给探活/索引/问答出口
					throw new AiError(error.code, EMBEDDING_DIMENSIONS_400_MESSAGE, {
						statusCode: error.statusCode,
					});
				}
				throw error;
			}
			const { response, latencyMs } = fetchResult;

			let payload: {
				model?: string;
				data?: Array<{ index?: number; embedding?: unknown }>;
				usage?: unknown;
			};
			try {
				payload = (await response.json()) as typeof payload;
			} catch (error) {
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_ERROR,
					"向量化模型响应不是合法 JSON",
					{ cause: error },
				);
			}

			if (!Array.isArray(payload.data) || payload.data.length === 0) {
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_ERROR,
					"向量化模型响应缺少有效向量数据（data）",
				);
			}

			const sorted = [...payload.data].sort(
				(a, b) => (a.index ?? 0) - (b.index ?? 0),
			);
			const embeddings: number[][] = [];
			for (const item of sorted) {
				if (
					!Array.isArray(item.embedding) ||
					item.embedding.length === 0 ||
					!item.embedding.every(
						(n): n is number => typeof n === "number" && Number.isFinite(n),
					)
				) {
					throw new AiError(
						AI_ERROR_CODES.AI_UPSTREAM_ERROR,
						"向量化模型返回的向量格式无效",
					);
				}
				embeddings.push(item.embedding);
			}

			const detectedDim = embeddings[0]?.length ?? 0;
			if (detectedDim <= 0) {
				throw new AiError(
					AI_ERROR_CODES.AI_UPSTREAM_ERROR,
					"向量化模型返回了空向量",
				);
			}

			for (const vector of embeddings) {
				if (vector.length !== detectedDim) {
					throw new AiError(
						AI_ERROR_CODES.AI_UPSTREAM_ERROR,
						"向量化模型同批次返回的向量维度不一致",
					);
				}
			}

			return {
				embeddings,
				detectedDim,
				model:
					typeof payload.model === "string" && payload.model.trim()
						? payload.model
						: request.model,
				usage: extractUsage(payload.usage),
				latencyMs,
			};
		},
	};
}
