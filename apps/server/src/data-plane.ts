import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import {
	AI_ERROR_CODES,
	type AiChatSseEvent,
	createAiModule,
	isAiError,
} from "@cloudstorage/api/ai";
import type { Context as ApiContext } from "@cloudstorage/api/context";
import {
	badRequest,
	gone,
	httpStatusForDomainError,
} from "@cloudstorage/api/lib/errors";
import { extensionOf, guessMimeType } from "@cloudstorage/api/lib/names";
import { getActiveNode, getNodeById } from "@cloudstorage/api/lib/nodes";
import {
	createObjectModule,
	isObjectError,
	type ObjectModule,
} from "@cloudstorage/api/objects";
import { createShareAccess } from "@cloudstorage/api/share-access";
import {
	createUploadTaskModule,
	isUploadError,
	type UploadErrorCode,
} from "@cloudstorage/api/uploads";
import { normalizeCookieSecure } from "@cloudstorage/auth";
import type { Database } from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import { ORPCError } from "@orpc/server";
import type { Hono } from "hono";
import { z } from "zod";

import { createContext } from "./context";
import type { Services } from "./services";

const CHUNK_LIMIT = 64 * 1024 * 1024;

/** 模块错误码到数据面状态码；错误体沿用 `{ error, message }`，error 用稳定码。 */
const UPLOAD_ERROR_STATUS: Record<UploadErrorCode, number> = {
	task_not_found: 404,
	// 数据面对他人的任务回 404，保持与改造前一致，不泄露任务是否存在。
	forbidden: 404,
	read_only: 403,
	lease_lost: 403,
	status_not_allowed: 409,
	offset_conflict: 409,
	temp_missing: 409,
	quota_exceeded: 400,
	invalid_part: 400,
};

function uploadTaskModule(context: ApiContext) {
	return createUploadTaskModule({
		db: context.db,
		storage: context.storage,
		queue: context.queue,
		now: context.now,
	});
}

function objectModule(context: ApiContext): ObjectModule {
	return createObjectModule({
		db: context.db,
		storage: context.storage,
		now: context.now,
	});
}

/**
 * 数据面只把模块错误映射成 HTTP：状态码由适配器决定，`error` 只用稳定码。
 * 非模块错误原样上抛，交给应用级 onError 统一返回 INTERNAL_SERVER_ERROR。
 */
function uploadPartErrorResponse(
	c: { json: (body: unknown, status?: number) => Response },
	error: unknown,
): Response {
	if (!isUploadError(error)) throw error;
	return json(c, UPLOAD_ERROR_STATUS[error.code], error.code, error.message);
}

function json(
	c: { json: (body: unknown, status?: number) => Response },
	status: number,
	code: string,
	message: string,
): Response {
	return c.json({ error: code, message }, status);
}

/**
 * 已软删资源的统一 410 JSON：状态码查共享领域错误表，响应体固定 `{ error: "GONE", message: "资源已删除" }`；
 * 节点读取、缩略图与批量下载共用，避免重复拼装 gone() 的映射结果。
 */
function goneJson(c: {
	json: (body: unknown, status?: number) => Response;
}): Response {
	const deleted = gone();
	return json(
		c,
		httpStatusForDomainError(deleted.code),
		deleted.code,
		deleted.message,
	);
}

/**
 * 错误响应之前把未读完的请求体读完，但最多读 `maxBytes` 字节。
 * 浏览器经同源代理上传大分片时，服务端不消费请求体就提前回响应，
 * 代理侧连接会被重置，客户端只能看到 `Failed to fetch`，看不到可读的错误体。
 *
 * 读取必须有界：未鉴权请求也能走到这里，无限读等于把请求体大小变成服务端开销。
 * 合法分片（不超过 CHUNK_LIMIT）会被完整读完，错误体照常送达；
 * 超过上限时不再等待剩余字节，直接取消读取。
 */
export async function drainRequestBody(
	body: ReadableStream<Uint8Array> | null,
	maxBytes = CHUNK_LIMIT,
): Promise<void> {
	if (!body) return;
	const reader = body.getReader();
	let read = 0;
	try {
		while (read < maxBytes) {
			const { done, value } = await reader.read();
			if (done) {
				reader.releaseLock();
				return;
			}
			read += value.byteLength;
		}
	} catch {
		// 请求体已被消费或客户端已断开，无需再处理。
		return;
	}
	// 超出上限：取消读取，避免未鉴权的超大请求让服务端无界消费请求体。
	await reader.cancel().catch(() => undefined);
}

/** 鉴权通过的请求上下文：`user` 已收窄为非空，端点内不必再判空。 */
type AuthenticatedContext = ApiContext & {
	user: NonNullable<ApiContext["user"]>;
};

async function adminContext(
	deps: Services,
	c: Parameters<typeof createContext>[0]["context"],
) {
	const cookies: string[] = [];
	const context = await createContext({ deps, context: c, cookies });
	if (!context.user || !context.session) {
		return { error: json(c, 401, "UNAUTHORIZED", "请先登录") };
	}
	if (context.user.disabled) {
		return { error: json(c, 401, "UNAUTHORIZED", "账号已被停用") };
	}
	if (context.user.mustChangePassword) {
		return { error: json(c, 403, "FORBIDDEN", "请先修改初始密码") };
	}
	return { context: context as AuthenticatedContext };
}

type RangeResult = { start: number; end: number } | null | "invalid";

function parseRange(header: string | undefined, size: number): RangeResult {
	if (!header) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return "invalid";
	const [, startRaw, endRaw] = match;
	if (!startRaw && !endRaw) return "invalid";
	let start: number;
	let end: number;
	if (!startRaw) {
		const suffix = Number(endRaw);
		if (!Number.isFinite(suffix) || suffix <= 0) return "invalid";
		start = Math.max(0, size - suffix);
		end = size - 1;
	} else {
		start = Number(startRaw);
		end = endRaw ? Number(endRaw) : size - 1;
	}
	if (!Number.isFinite(start) || !Number.isFinite(end)) return "invalid";
	if (start > end || start >= size) return "invalid";
	return { start, end: Math.min(end, size - 1) };
}

function contentDisposition(
	type: "inline" | "attachment",
	name: string,
): string {
	return `${type}; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function streamResponse(
	stream: Readable,
	status: number,
	headers: Record<string, string>,
): Response {
	return new Response(Readable.toWeb(stream) as ReadableStream, {
		status,
		headers,
	});
}

const TEXT_LIKE = new Set([
	"text/html",
	"image/svg+xml",
	"application/xml",
	"text/xml",
	"text/markdown",
]);

function addPreviewSecurityHeaders(
	headers: Record<string, string>,
	mime: string,
): void {
	headers["X-Content-Type-Options"] = "nosniff";
	if (TEXT_LIKE.has(mime)) {
		headers["Content-Security-Policy"] =
			"sandbox; default-src 'none'; style-src 'unsafe-inline'";
	} else {
		headers["Content-Security-Policy"] =
			"default-src 'none'; frame-ancestors 'self'";
	}
}

function shareHeaders(headers: Record<string, string>): Record<string, string> {
	return { ...headers, "X-Robots-Tag": "noindex, nofollow" };
}

async function streamNodeContent(
	context: ApiContext,
	nodeId: string,
	mode: "inline" | "attachment",
	extraHeaders: Record<string, string> = {},
	rangeHeader?: string,
	ifNoneMatch?: string,
): Promise<Response> {
	const objects = objectModule(context);
	const { node, placement, stat: objectStat } = await objects.statFile(nodeId);
	const size = objectStat?.size ?? Number(placement.size);
	const mime =
		node.mimeType ?? guessMimeType(node.name) ?? "application/octet-stream";
	const etag = `"${placement.checksum ?? `${node.id}-${size}`}"`;
	const headers: Record<string, string> = {
		"Content-Type": mime,
		"Accept-Ranges": "bytes",
		ETag: etag,
		"Content-Disposition": contentDisposition(mode, node.name),
		"Cache-Control": "private, max-age=0, must-revalidate",
		...extraHeaders,
	};
	addPreviewSecurityHeaders(headers, mime);

	if (ifNoneMatch && ifNoneMatch === etag) {
		return new Response(null, { status: 304, headers });
	}

	const range = parseRange(rangeHeader, size);
	if (range === "invalid") {
		headers["Content-Range"] = `bytes */${size}`;
		return new Response(null, { status: 416, headers });
	}

	const { object } = await objects.readObject(
		nodeId,
		range ? { start: range.start, end: range.end } : undefined,
	);
	if (range) {
		headers["Content-Range"] = `bytes ${range.start}-${range.end}/${size}`;
		headers["Content-Length"] = String(range.end - range.start + 1);
		return streamResponse(object.stream, 206, headers);
	}
	headers["Content-Length"] = String(size);
	return streamResponse(object.stream, 200, headers);
}

function shareAccessFor(context: ApiContext) {
	return createShareAccess({
		db: context.db,
		redis: context.redis,
		secret: context.env.BETTER_AUTH_SECRET,
		secureCookie:
			context.requestSecure ??
			normalizeCookieSecure(context.env.COOKIE_SECURE) === "true",
		now: context.now,
	});
}

function shareErrorResponse(
	c: { json: (body: unknown, status?: number) => Response },
	error: unknown,
	fallbackMessage = "分享内容不存在",
): Response {
	const objectResponse = objectErrorResponse(c, error, {
		notFound: "文件不存在",
		notFile: "该节点不是文件",
	});
	if (objectResponse) return objectResponse;
	if (error instanceof ORPCError) {
		return json(
			c,
			httpStatusForDomainError(error.code),
			error.code,
			error.message || fallbackMessage,
		);
	}
	return json(c, 500, "INTERNAL_SERVER_ERROR", fallbackMessage);
}

/**
 * 对象模块错误码到数据面响应：状态码与文案沿用改造前行为，未知内部细节不泄漏。
 * 返回 null 表示不是对象模块错误，交给调用方继续映射。
 */
function objectErrorResponse(
	c: { json: (body: unknown, status?: number) => Response },
	error: unknown,
	messages: { notFound: string; notFile: string },
): Response | null {
	if (!isObjectError(error)) return null;
	switch (error.code) {
		case "node_not_found":
		case "placement_missing":
			return json(c, 404, "NOT_FOUND", messages.notFound);
		case "node_deleted":
			return goneJson(c);
		case "not_a_file":
			return json(c, 400, "BAD_REQUEST", messages.notFile);
		default:
			return json(c, 500, "INTERNAL_SERVER_ERROR", "服务器处理请求失败");
	}
}

/**
 * 节点/文件夹读取路由的统一错误映射：领域错误状态查共享表，响应体保持 JSON `{ error, message }`。
 * - 资源不存在：按路由原有文案返回 404 NOT_FOUND；
 * - 存在但已软删（deletedAt 非空）：返回 410 GONE；不改全局
 *   getActiveNode 语义，分享访问对软删目标仍按 NOT_FOUND 404；
 * - 对象模块错误按稳定错误码映射（已删除 410、非文件 400、读取失败 500）；
 * - 其余领域错误按共享表映射（如 400 BAD_REQUEST 的「该节点不是文件/文件夹」）；
 * - 未知错误统一 500，message 用通用文案，不泄漏内部细节。
 */
async function nodeReadErrorResponse(
	c: { json: (body: unknown, status?: number) => Response },
	db: Database,
	nodeId: string,
	error: unknown,
	notFoundMessage: string,
	notFileMessage = "该节点不是文件",
): Promise<Response> {
	const objectResponse = objectErrorResponse(c, error, {
		notFound: notFoundMessage,
		notFile: notFileMessage,
	});
	if (objectResponse) return objectResponse;
	if (error instanceof ORPCError) {
		const status = httpStatusForDomainError(error.code);
		if (status === 404) {
			const node = await getNodeById(db, nodeId).catch(() => null);
			if (node?.deletedAt) return goneJson(c);
			return json(c, 404, "NOT_FOUND", notFoundMessage);
		}
		if (status === 410) {
			return json(c, 410, "GONE", error.message || "资源已删除");
		}
		if (status === 500) {
			return json(c, 500, "INTERNAL_SERVER_ERROR", "服务器处理请求失败");
		}
		return json(c, status, error.code, error.message || "服务器处理请求失败");
	}
	return json(c, 500, "INTERNAL_SERVER_ERROR", "服务器处理请求失败");
}

const DEFAULT_AI_SSE_HEARTBEAT_MS = 15_000;
const SSE_KEEPALIVE_COMMENT = ": ping\n\n";

const aiChatStreamInputSchema = z.object({
	sessionId: z.string().trim().min(1).optional(),
	question: z
		.string()
		.trim()
		.min(1, "请输入提问内容")
		.max(4_000, "提问内容长度不能超过 4000 个字符"),
	scopeType: z.enum(["workspace", "folder", "file"]).optional(),
	scopeNodeId: z.string().trim().min(1).nullable().optional(),
});

function formatSseEventFrame(event: AiChatSseEvent): string {
	return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function aiChatPreFlightErrorResponse(
	c: { json: (body: unknown, status?: number) => Response },
	error: unknown,
): Response {
	if (!isAiError(error)) {
		return json(c, 500, "INTERNAL_SERVER_ERROR", "发起问答失败");
	}
	switch (error.code) {
		case AI_ERROR_CODES.NOT_FOUND:
			return json(c, 404, "NOT_FOUND", error.message);
		case AI_ERROR_CODES.AI_SCOPE_GONE:
			return json(c, 410, "GONE", error.message);
		case AI_ERROR_CODES.AI_SESSION_READ_ONLY:
			return c.json(
				{
					error: "SESSION_READ_ONLY",
					message: error.message,
					readOnly: true,
				},
				409,
			);
		case AI_ERROR_CODES.AI_DISABLED:
		case AI_ERROR_CODES.AI_NOT_CONFIGURED:
		case AI_ERROR_CODES.AI_DIMENSION_MISMATCH:
		case AI_ERROR_CODES.BAD_REQUEST:
			return json(c, 400, error.code, error.message);
		default:
			return json(c, 500, "INTERNAL_SERVER_ERROR", error.message);
	}
}

export const AI_CHAT_SSE_GENERIC_ERROR_MESSAGE =
	"问答服务暂时不可用，请稍后重试";

export interface AiChatSsePumpOptions {
	events: AsyncIterable<AiChatSseEvent>;
	streamAbort: AbortController;
	enqueue: (chunk: Uint8Array) => void;
	close: () => void;
	isClosed: () => boolean;
	markClosed: () => void;
	onCleanup?: () => void;
}

/**
 * 将问答事件流编码并写入 SSE 输出；写入失败（如客户端断连）时立即中止上游，
 * 非 AiError 未知异常统一脱敏，避免泄露底层错误细节。
 */
export async function pumpAiChatSseEvents(
	options: AiChatSsePumpOptions,
): Promise<void> {
	const encoder = new TextEncoder();
	try {
		for await (const event of options.events) {
			if (options.isClosed() || options.streamAbort.signal.aborted) {
				break;
			}
			try {
				options.enqueue(encoder.encode(formatSseEventFrame(event)));
			} catch {
				options.markClosed();
				options.streamAbort.abort(new Error("stream_closed"));
				break;
			}
		}
	} catch (error) {
		if (!options.isClosed() && !options.streamAbort.signal.aborted) {
			const isKnownAiError = isAiError(error);
			if (!isKnownAiError) {
				console.error("[ai-chat-sse] 流式响应推送发生未知异常", error);
			}
			const code = isKnownAiError ? error.code : "INTERNAL_SERVER_ERROR";
			const message =
				isKnownAiError && error.message
					? error.message
					: AI_CHAT_SSE_GENERIC_ERROR_MESSAGE;
			try {
				options.enqueue(
					encoder.encode(
						formatSseEventFrame({
							type: "error",
							code,
							message,
						}),
					),
				);
			} catch {
				// 流已关闭时忽略
			}
		}
	} finally {
		options.markClosed();
		options.onCleanup?.();
		try {
			options.close();
		} catch {
			// 已关闭或已取消时忽略
		}
	}
}

export function registerDataPlane(app: Hono, deps: Services): void {
	app.post("/data/ai/chat/stream", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) {
			await drainRequestBody(c.req.raw.body, 1024 * 1024);
			return auth.error;
		}
		const { context } = auth;

		let rawBody: unknown;
		try {
			rawBody = await c.req.json();
		} catch {
			return json(c, 400, "BAD_REQUEST", "请求体不是有效的 JSON");
		}
		const parsed = aiChatStreamInputSchema.safeParse(rawBody);
		if (!parsed.success) {
			const firstIssue = parsed.error.issues[0];
			return json(
				c,
				400,
				"BAD_REQUEST",
				firstIssue?.message ?? "问答请求参数无效",
			);
		}

		const streamAbort = new AbortController();
		const rawSignal = c.req.raw.signal;
		const onRawAbort = () => {
			streamAbort.abort(rawSignal?.reason);
		};
		if (rawSignal) {
			if (rawSignal.aborted) {
				streamAbort.abort(rawSignal.reason);
			} else {
				rawSignal.addEventListener("abort", onRawAbort, { once: true });
			}
		}

		const ai = createAiModule({
			db: context.db,
			encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
			storage: context.storage,
			queue: context.queue,
			fetch: context.aiFetch,
			now: context.now,
		});

		let chatTurn: Awaited<ReturnType<typeof ai.streamChat>>;
		try {
			chatTurn = await ai.streamChat({
				userId: context.user.id,
				sessionId: parsed.data.sessionId,
				question: parsed.data.question,
				scopeType: parsed.data.scopeType,
				scopeNodeId: parsed.data.scopeNodeId,
				signal: streamAbort.signal,
			});
		} catch (error) {
			rawSignal?.removeEventListener("abort", onRawAbort);
			return aiChatPreFlightErrorResponse(c, error);
		}

		const encoder = new TextEncoder();
		const heartbeatMs = deps.aiSseHeartbeatMs ?? DEFAULT_AI_SSE_HEARTBEAT_MS;
		let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
		let pumpPromise: Promise<void> | null = null;
		let streamClosed = false;

		const readable = new ReadableStream<Uint8Array>({
			start(controller) {
				if (heartbeatMs > 0) {
					heartbeatTimer = setInterval(() => {
						if (streamClosed || streamAbort.signal.aborted) return;
						try {
							controller.enqueue(encoder.encode(SSE_KEEPALIVE_COMMENT));
						} catch {
							// 流已关闭时忽略
						}
					}, heartbeatMs);
					heartbeatTimer.unref?.();
				}

				pumpPromise = pumpAiChatSseEvents({
					events: chatTurn.events,
					streamAbort,
					enqueue: (chunk) => controller.enqueue(chunk),
					close: () => controller.close(),
					isClosed: () => streamClosed,
					markClosed: () => {
						streamClosed = true;
					},
					onCleanup: () => {
						if (heartbeatTimer !== undefined) {
							clearInterval(heartbeatTimer);
							heartbeatTimer = undefined;
						}
						rawSignal?.removeEventListener("abort", onRawAbort);
					},
				});
			},
			async cancel() {
				streamClosed = true;
				if (heartbeatTimer !== undefined) {
					clearInterval(heartbeatTimer);
					heartbeatTimer = undefined;
				}
				streamAbort.abort(new Error("client_cancelled"));
				if (pumpPromise) {
					await pumpPromise.catch(() => undefined);
				}
			},
		});

		return new Response(readable, {
			status: 200,
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				"X-Accel-Buffering": "no",
			},
		});
	});
	app.post("/data/uploads/:id/chunks", async (c) => {
		const body = c.req.raw.body;
		const auth = await adminContext(deps, c);
		if ("error" in auth) {
			await drainRequestBody(body);
			return auth.error;
		}
		const { context } = auth;
		const userId = context.user.id;
		if (!body) {
			return json(c, 400, "invalid_part", "缺少分片内容");
		}
		// 只留在传输层必要的护栏；分片是否合法由模块判断。
		const declaredLength = Number(c.req.header("content-length") ?? 0);
		if (declaredLength > CHUNK_LIMIT) {
			await drainRequestBody(body);
			return json(c, 400, "invalid_part", "分片过大");
		}
		try {
			// 鉴权、读请求流都在这里；偏移、状态、只读与大小校验由模块在落盘前完成。
			const result = await uploadTaskModule(context).appendPart({
				taskId: c.req.param("id"),
				userId,
				offset: Number(c.req.query("offset")),
				contentLength: declaredLength > 0 ? declaredLength : null,
				checksum: c.req.header("x-chunk-checksum") ?? null,
				// 租约由数据面原样转发；校验与判定都在模块里，端点不做判断。
				leaseId: c.req.header("x-upload-lease") ?? null,
				body,
			});
			return c.json(result);
		} catch (error) {
			// 校验类错误在落盘之前抛出时请求体还没被读完；先读完再回错误，客户端才收得到可读原因。
			await drainRequestBody(body);
			return uploadPartErrorResponse(c, error);
		}
	});

	app.get("/data/nodes/:id/content", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		try {
			return await streamNodeContent(
				auth.context,
				c.req.param("id"),
				"inline",
				{},
				c.req.header("range"),
				c.req.header("if-none-match"),
			);
		} catch (error) {
			return nodeReadErrorResponse(
				c,
				auth.context.db,
				c.req.param("id"),
				error,
				"文件不存在",
			);
		}
	});

	app.get("/data/nodes/:id/download", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		try {
			return await streamNodeContent(
				auth.context,
				c.req.param("id"),
				"attachment",
				{},
				c.req.header("range"),
				c.req.header("if-none-match"),
			);
		} catch (error) {
			return nodeReadErrorResponse(
				c,
				auth.context.db,
				c.req.param("id"),
				error,
				"文件不存在",
			);
		}
	});

	app.get("/data/nodes/:id/thumbnail", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		const nodeId = c.req.param("id");
		const thumbnailPath = objectModule(auth.context).thumbnailPath(nodeId);
		try {
			// 先按 id 判断节点是否已被软删：已删除资源统一 410，即使缩略图文件仍在。
			const node = await getNodeById(auth.context.db, nodeId);
			if (node?.deletedAt) return goneJson(c);
			const info = await stat(thumbnailPath);
			if (!info.isFile() || info.size === 0) {
				return json(c, 404, "NOT_FOUND", "缩略图不存在");
			}
			return streamResponse(createReadStream(thumbnailPath), 200, {
				"Content-Type": "image/webp",
				"Content-Length": String(info.size),
				"Cache-Control": "private, max-age=86400",
				"X-Content-Type-Options": "nosniff",
			});
		} catch (error) {
			// 缩略图缺失（ENOENT）仍是既有 404；其它意外错误统一 500，不泄漏内部细节。
			if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
				return json(c, 404, "NOT_FOUND", "缩略图不存在");
			}
			return json(c, 500, "INTERNAL_SERVER_ERROR", "服务器处理请求失败");
		}
	});

	app.get("/data/folders/:id/zip", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		try {
			const node = await getActiveNode(auth.context.db, c.req.param("id"));
			if (node.type !== "folder") throw badRequest("该节点不是文件夹");
			const stream = await objectModule(auth.context).packZip({
				roots: [{ id: node.id, name: node.name, includeDirectoryEntry: true }],
			});
			return streamResponse(stream, 200, {
				"Content-Type": "application/zip",
				"Content-Disposition": contentDisposition(
					"attachment",
					`${node.name}.zip`,
				),
				"Cache-Control": "no-store",
			});
		} catch (error) {
			return nodeReadErrorResponse(
				c,
				auth.context.db,
				c.req.param("id"),
				error,
				"文件夹不存在",
				"该节点不是文件夹",
			);
		}
	});

	app.get("/data/download", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		const ids = (c.req.query("ids") ?? "").split(",").filter(Boolean);
		if (!ids.length) return json(c, 400, "BAD_REQUEST", "缺少下载项目");
		try {
			const roots: { id: string; name: string }[] = [];
			let hasDeleted = false;
			for (const id of ids) {
				const node = await getNodeById(auth.context.db, id);
				if (node && !node.deletedAt) {
					roots.push({ id: node.id, name: node.name });
				} else if (node?.deletedAt) {
					hasDeleted = true;
				}
			}
			// 只要请求中存在已软删节点就统一 410：混合活跃项也不静默丢弃已删除项。
			if (hasDeleted) return goneJson(c);
			if (!roots.length) {
				return json(c, 404, "NOT_FOUND", "下载内容不存在");
			}
			const stream = await objectModule(auth.context).packZip({
				roots: roots.map((root) => ({
					id: root.id,
					name: root.name,
					includeDirectoryEntry: true,
				})),
			});
			return streamResponse(stream, 200, {
				"Content-Type": "application/zip",
				"Content-Disposition": contentDisposition("attachment", "download.zip"),
				"Cache-Control": "no-store",
			});
		} catch (error) {
			return nodeReadErrorResponse(
				c,
				auth.context.db,
				ids[0] ?? "",
				error,
				"下载内容不存在",
			);
		}
	});

	app.get("/data/shares/:token", async (c) => {
		const context = await createContext({ deps, context: c, cookies: [] });
		try {
			const info = await shareAccessFor(context).inspectShare({
				token: c.req.param("token"),
				cookieHeader: c.req.header("cookie"),
			});
			return c.json(
				{
					nodeType: info.nodeType,
					displayName: info.displayName,
					requiresPassword: info.requiresPassword,
					unlocked: info.unlocked,
					expiresAt: info.expiresAt,
					expired: info.expired,
				},
				200,
				shareHeaders({}),
			);
		} catch (error) {
			return shareErrorResponse(c, error, "分享链接不存在或已失效");
		}
	});

	app.get("/data/shares/:token/nodes/:nodeId/content", async (c) => {
		const context = await createContext({ deps, context: c, cookies: [] });
		try {
			const authorized = await shareAccessFor(context).authorizeNodeAccess({
				token: c.req.param("token"),
				cookieHeader: c.req.header("cookie"),
				nodeId: c.req.param("nodeId"),
				kind: "access",
				expectedType: "file",
			});
			return await streamNodeContent(
				context,
				authorized.node.id,
				"inline",
				shareHeaders({}),
				c.req.header("range"),
				c.req.header("if-none-match"),
			);
		} catch (error) {
			return shareErrorResponse(c, error, "分享内容不存在");
		}
	});

	app.get("/data/shares/:token/nodes/:nodeId/download", async (c) => {
		const context = await createContext({ deps, context: c, cookies: [] });
		try {
			const authorized = await shareAccessFor(context).authorizeNodeAccess({
				token: c.req.param("token"),
				cookieHeader: c.req.header("cookie"),
				nodeId: c.req.param("nodeId"),
				kind: "download",
				expectedType: "file",
			});
			return await streamNodeContent(
				context,
				authorized.node.id,
				"attachment",
				shareHeaders({}),
				c.req.header("range"),
				c.req.header("if-none-match"),
			);
		} catch (error) {
			return shareErrorResponse(c, error, "分享内容不存在");
		}
	});

	app.get("/data/shares/:token/zip", async (c) => {
		const context = await createContext({ deps, context: c, cookies: [] });
		try {
			const authorized = await shareAccessFor(context).authorizeNodeAccess({
				token: c.req.param("token"),
				cookieHeader: c.req.header("cookie"),
				nodeId: c.req.query("nodeId") || undefined,
				kind: "download",
				expectedType: "folder",
			});
			const target = authorized.node;
			const stream = await objectModule(context).packZip({
				roots: [
					{ id: target.id, name: target.name, includeDirectoryEntry: true },
				],
			});
			return streamResponse(
				stream,
				200,
				shareHeaders({
					"Content-Type": "application/zip",
					"Content-Disposition": contentDisposition(
						"attachment",
						`${target.name}.zip`,
					),
					"Cache-Control": "no-store",
				}),
			);
		} catch (error) {
			return shareErrorResponse(c, error, "分享内容不存在");
		}
	});
}

export { extensionOf, getActiveNode, sha256Hex, streamNodeContent };
