import type { AiChatSseEvent } from "./api-types";

export type AiChatHttpError = {
	status: number;
	code: string;
	message: string;
	readOnly: boolean;
};

const VALID_EVENT_TYPES = new Set<AiChatSseEvent["type"]>([
	"session",
	"status",
	"citations",
	"delta",
	"done",
	"error",
]);

function parseEventBlock(block: string): AiChatSseEvent | null {
	const lines = block.split("\n");
	let eventName: string | null = null;
	const dataLines: string[] = [];

	for (const rawLine of lines) {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (!line || line.startsWith(":")) {
			continue;
		}
		const colonIdx = line.indexOf(":");
		const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
		let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
		if (value.startsWith(" ")) {
			value = value.slice(1);
		}
		if (field === "event") {
			eventName = value.trim();
		} else if (field === "data") {
			dataLines.push(value);
		}
	}

	if (dataLines.length === 0) {
		return null;
	}

	const payloadText = dataLines.join("\n").trim();
	if (!payloadText) {
		return null;
	}

	try {
		const parsed = JSON.parse(payloadText) as Record<string, unknown>;
		if (!parsed || typeof parsed !== "object") {
			return null;
		}
		const rawType =
			typeof parsed.type === "string" ? parsed.type : (eventName ?? "");
		if (!VALID_EVENT_TYPES.has(rawType as AiChatSseEvent["type"])) {
			return null;
		}
		return {
			...parsed,
			type: rawType,
		} as AiChatSseEvent;
	} catch {
		return null;
	}
}

export type SseEventParser = {
	push: (chunk: string) => AiChatSseEvent[];
	flush: () => AiChatSseEvent[];
};

/**
 * 增量 SSE 帧解析器：支持跨 chunk 拆分、CRLF/LF、注释心跳（`: ping`）与多行 `data:`。
 */
export function createSseEventParser(): SseEventParser {
	let buffer = "";

	function extractCompleteBlocks(): AiChatSseEvent[] {
		const events: AiChatSseEvent[] = [];
		const normalized = buffer.replace(/\r\n/g, "\n");
		const parts = normalized.split("\n\n");
		buffer = parts.pop() ?? "";

		for (const part of parts) {
			const trimmed = part.trim();
			if (!trimmed) {
				continue;
			}
			const event = parseEventBlock(part);
			if (event) {
				events.push(event);
			}
		}
		return events;
	}

	return {
		push(chunk: string): AiChatSseEvent[] {
			if (!chunk) {
				return [];
			}
			buffer += chunk;
			return extractCompleteBlocks();
		},
		flush(): AiChatSseEvent[] {
			const trailing = buffer.replace(/\r\n/g, "\n").trim();
			buffer = "";
			if (!trailing) {
				return [];
			}
			const event = parseEventBlock(trailing);
			return event ? [event] : [];
		},
	};
}

/**
 * 消费 `Response.body` 的 SSE 字节流并按序回调解析后的事件。
 */
export async function consumeSseStream(
	body: ReadableStream<Uint8Array>,
	onEvent: (event: AiChatSseEvent) => void,
	requireTerminal = false,
): Promise<void> {
	let terminal = false;
	function emit(event: AiChatSseEvent) {
		if (event.type === "done" || event.type === "error") terminal = true;
		onEvent(event);
	}
	const reader = body.getReader();
	const decoder = new TextDecoder("utf-8");
	const parser = createSseEventParser();

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) {
				break;
			}
			if (value && value.byteLength > 0) {
				const text = decoder.decode(value, { stream: true });
				for (const event of parser.push(text)) {
					emit(event);
				}
			}
		}
		const tail = decoder.decode();
		if (tail) {
			for (const event of parser.push(tail)) {
				emit(event);
			}
		}
		for (const event of parser.flush()) {
			emit(event);
		}
		if (requireTerminal && !terminal) throw new Error("连接已中断");
	} finally {
		reader.releaseLock();
	}
}

/**
 * 解析流式接口预检阶段的 HTTP 非 2xx 错误响应。
 */
export async function parseAiChatErrorResponse(
	response: Response,
): Promise<AiChatHttpError> {
	let code = `HTTP_${response.status}`;
	let message = `请求失败（${response.status}）`;
	let readOnly = false;

	try {
		const data = (await response.json()) as {
			error?: unknown;
			code?: unknown;
			message?: unknown;
			readOnly?: unknown;
		};
		if (typeof data.error === "string" && data.error) {
			code = data.error;
		} else if (typeof data.code === "string" && data.code) {
			code = data.code;
		}
		if (typeof data.message === "string" && data.message) {
			message = data.message;
		}
		if (data.readOnly === true || code === "SESSION_READ_ONLY") {
			readOnly = true;
		}
	} catch {
		// 非 JSON 响应沿用默认状态码文案
	}

	return {
		status: response.status,
		code,
		message,
		readOnly,
	};
}
