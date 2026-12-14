import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import type { Context as ApiContext } from "@cloudstorage/api/context";
import {
	badRequest,
	gone,
	httpStatusForDomainError,
	notFound,
} from "@cloudstorage/api/lib/errors";
import { extensionOf, guessMimeType } from "@cloudstorage/api/lib/names";
import {
	collectSubtreeIds,
	getActiveNode,
	getChildren,
	getNodeById,
} from "@cloudstorage/api/lib/nodes";
import { createShareAccess } from "@cloudstorage/api/share-access";
import {
	createUploadTaskModule,
	isUploadError,
	type UploadErrorCode,
} from "@cloudstorage/api/uploads";
import { normalizeCookieSecure } from "@cloudstorage/auth";
import {
	and,
	type Database,
	eq,
	objectPlacements,
	storageConnections,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import { ORPCError } from "@orpc/server";
import { ZipArchive } from "archiver";
import type { Hono } from "hono";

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

async function filePlacement(context: ApiContext, nodeId: string) {
	const node = await getActiveNode(context.db, nodeId);
	if (node.type !== "file") throw badRequest("该节点不是文件");
	const placements = await context.db
		.select({ placement: objectPlacements, connection: storageConnections })
		.from(objectPlacements)
		.innerJoin(
			storageConnections,
			eq(objectPlacements.connectionId, storageConnections.id),
		)
		.where(
			and(
				eq(objectPlacements.nodeId, node.id),
				eq(objectPlacements.status, "active"),
			),
		)
		.orderBy(objectPlacements.createdAt);
	const first = placements[0];
	if (!first) throw notFound("文件不存在");
	return { node, placement: first.placement, connection: first.connection };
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
	const { node, placement, connection } = await filePlacement(context, nodeId);
	const adapter = context.storage.adapterFor(connection);
	const adapterStat = await adapter.statObject(placement.objectKey);
	const size = adapterStat?.size ?? Number(placement.size);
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

	const object = await adapter.getObject(
		placement.objectKey,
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

async function collectFilesUnder(
	context: ApiContext,
	rootId: string,
	prefix: string,
): Promise<{ id: string; path: string }[]> {
	const node = await getNodeById(context.db, rootId);
	if (!node || node.deletedAt) return [];
	if (node.type === "file") {
		return [
			{ id: node.id, path: prefix ? `${prefix}/${node.name}` : node.name },
		];
	}
	const result: { id: string; path: string }[] = [];
	const children = await getChildren(context.db, node.id);
	for (const child of children) {
		result.push(
			...(await collectFilesUnder(
				context,
				child.id,
				prefix ? `${prefix}/${node.name}` : node.name,
			)),
		);
		if (result.length > 20_000) break;
	}
	return result;
}

async function buildZipStream(
	context: ApiContext,
	roots: { id: string; name: string }[],
): Promise<Readable> {
	const archive = new ZipArchive({ zlib: { level: 6 } });
	const entries: { id: string; path: string }[] = [];
	for (const root of roots) {
		const node = await getNodeById(context.db, root.id);
		if (!node || node.deletedAt) continue;
		if (node.type === "file") {
			entries.push({ id: node.id, path: root.name });
			continue;
		}
		archive.append(Buffer.alloc(0), { name: `${root.name}/` });
		entries.push(...(await collectFilesUnder(context, node.id, root.name)));
	}
	for (const entry of entries) {
		try {
			const { placement, connection } = await filePlacement(context, entry.id);
			const adapter = context.storage.adapterFor(connection);
			const object = await adapter.getObject(placement.objectKey);
			archive.append(object.stream, { name: entry.path });
		} catch {
			// 无法读取的项目跳过，ZIP 仍可完成。
		}
	}
	void archive.finalize();
	return archive;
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
 * 节点/文件夹读取路由的统一错误映射：领域错误状态查共享表，响应体保持 JSON `{ error, message }`。
 * - 资源不存在：按路由原有文案返回 404 NOT_FOUND；
 * - 存在但已软删（deletedAt 非空）：在 catch 中按 id 查库区分，返回 410 GONE；不改全局
 *   getActiveNode 语义，分享访问对软删目标仍按 NOT_FOUND 404；
 * - 其余领域错误按共享表映射（如 400 BAD_REQUEST 的「该节点不是文件/文件夹」）；
 * - 未知错误统一 500，message 用通用文案，不泄漏内部细节。
 */
async function nodeReadErrorResponse(
	c: { json: (body: unknown, status?: number) => Response },
	db: Database,
	nodeId: string,
	error: unknown,
	notFoundMessage: string,
): Promise<Response> {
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

export function registerDataPlane(app: Hono, deps: Services): void {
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
		const thumbnailPath = `${auth.context.storage.rootDir}/.thumbnails/${nodeId}.webp`;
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
			const stream = await buildZipStream(auth.context, [
				{ id: node.id, name: node.name },
			]);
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
			);
		}
	});

	app.get("/data/download", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		const ids = (c.req.query("ids") ?? "").split(",").filter(Boolean);
		if (!ids.length) return json(c, 400, "BAD_REQUEST", "缺少下载项目");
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
		const stream = await buildZipStream(auth.context, roots);
		return streamResponse(stream, 200, {
			"Content-Type": "application/zip",
			"Content-Disposition": contentDisposition("attachment", "download.zip"),
			"Cache-Control": "no-store",
		});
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
			const stream = await buildZipStream(context, [
				{ id: target.id, name: target.name },
			]);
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

export {
	collectSubtreeIds,
	extensionOf,
	getActiveNode,
	sha256Hex,
	streamNodeContent,
};
