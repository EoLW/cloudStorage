import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Context as ApiContext } from "@cloudstorage/api/context";
import { newId } from "@cloudstorage/api/lib/audit";
import { extensionOf, guessMimeType } from "@cloudstorage/api/lib/names";
import {
	collectSubtreeIds,
	getActiveNode,
	getChildren,
	getNodeById,
} from "@cloudstorage/api/lib/nodes";
import { adapterForConnection } from "@cloudstorage/api/lib/objects";
import {
	ensureUploadsDir,
	fileSize,
	tempUploadPath,
} from "@cloudstorage/api/lib/uploads";
import {
	assertNodeInShare,
	resolveShareByToken,
	shareUnlocked,
} from "@cloudstorage/api/routers/shares";
import {
	and,
	eq,
	objectPlacements,
	shareLinks,
	sql,
	storageConnections,
	uploadParts,
	uploadTasks,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import { ZipArchive } from "archiver";
import type { Hono } from "hono";

import { createContext } from "./context";
import type { Services } from "./services";

const CHUNK_LIMIT = 64 * 1024 * 1024;

function json(
	c: { json: (body: unknown, status?: number) => Response },
	status: number,
	code: string,
	message: string,
): Response {
	return c.json({ error: code, message }, status);
}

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
	return { context };
}

async function filePlacement(context: ApiContext, nodeId: string) {
	const node = await getActiveNode(context.db, nodeId);
	if (node.type !== "file") throw new Error("NOT_FILE");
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
	if (!first) throw new Error("NO_PLACEMENT");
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
	const adapter = adapterForConnection(context, connection);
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
			const adapter = adapterForConnection(context, connection);
			const object = await adapter.getObject(placement.objectKey);
			archive.append(object.stream, { name: entry.path });
		} catch {
			// 无法读取的项目跳过，ZIP 仍可完成。
		}
	}
	void archive.finalize();
	return archive;
}

async function touchShare(
	context: ApiContext,
	shareId: string,
	kind: "access" | "download",
): Promise<void> {
	try {
		await context.db
			.update(shareLinks)
			.set({
				accessCount: sql`${shareLinks.accessCount} + ${kind === "access" ? 1 : 0}`,
				downloadCount: sql`${shareLinks.downloadCount} + ${kind === "download" ? 1 : 0}`,
				lastAccessedAt: new Date(),
			})
			.where(eq(shareLinks.id, shareId));
	} catch {
		// 统计失败不阻断访问。
	}
}

export function registerDataPlane(app: Hono, deps: Services): void {
	app.post("/data/uploads/:id/chunks", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		const { context } = auth;
		const taskId = c.req.param("id");
		const rows = await context.db
			.select()
			.from(uploadTasks)
			.where(eq(uploadTasks.id, taskId))
			.limit(1);
		const task = rows[0];
		if (!task || task.userId !== context.user?.id) {
			return json(c, 404, "NOT_FOUND", "上传任务不存在");
		}
		if (task.mode !== "local")
			return json(c, 400, "BAD_REQUEST", "该任务不支持本地上传分片");
		if (task.status === "cancelled" || task.status === "completed") {
			return json(c, 409, "CONFLICT", "上传任务已结束");
		}
		const offset = Number(c.req.query("offset"));
		if (!Number.isInteger(offset) || offset < 0) {
			return json(c, 400, "BAD_REQUEST", "上传偏移量不合法");
		}
		const current = Number(task.uploadedBytes);
		if (offset < current) {
			return c.json({
				uploadedBytes: current,
				completed: current >= Number(task.size),
			});
		}
		if (offset > current) {
			return json(c, 409, "CONFLICT", "上传偏移量与服务器记录不一致");
		}
		if (!c.req.raw.body) return json(c, 400, "BAD_REQUEST", "缺少分片内容");
		const contentLength = Number(c.req.header("content-length") ?? 0);
		if (contentLength > CHUNK_LIMIT)
			return json(c, 400, "BAD_REQUEST", "分片过大");

		await ensureUploadsDir(context.storage.rootDir);
		const path = tempUploadPath(context.storage.rootDir, task.id);
		const exists = await stat(path)
			.then((value) => value.isFile())
			.catch(() => false);
		if (!exists && current > 0) {
			return json(c, 409, "CONFLICT", "服务器临时分片已丢失，请重新开始上传");
		}
		if (!exists) {
			const handle = await open(path, "w");
			await handle.close();
		}
		const actualSize = await fileSize(path);
		if (actualSize < current) {
			return json(c, 409, "CONFLICT", "服务器临时分片不完整，请重新开始上传");
		}

		const checksumHeader = c.req.header("x-chunk-checksum");
		const hash = createHash("sha256");
		let written = 0;
		const meter = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				written += chunk.length;
				hash.update(chunk);
				callback(null, chunk);
			},
		});
		const source = Readable.fromWeb(c.req.raw.body as never);
		const target = createWriteStream(path, { flags: "r+", start: offset });
		try {
			await pipeline(source, meter, target);
		} catch (error) {
			return json(
				c,
				500,
				"UPLOAD_FAILED",
				`写入分片失败：${(error as Error).message}`,
			);
		}
		if (contentLength > 0 && written !== contentLength) {
			return json(c, 400, "BAD_REQUEST", "分片长度与 Content-Length 不一致");
		}
		if (checksumHeader && hash.digest("hex") !== checksumHeader.toLowerCase()) {
			return json(c, 400, "CHECKSUM_MISMATCH", "分片校验失败，请重试");
		}
		const uploadedBytes = offset + written;
		const partNumber = Math.floor(offset / Math.max(1, task.chunkSize)) + 1;
		await context.db
			.update(uploadTasks)
			.set({ uploadedBytes, status: "uploading", updatedAt: new Date() })
			.where(eq(uploadTasks.id, task.id));
		await context.db
			.insert(uploadParts)
			.values({
				id: newId("part"),
				taskId: task.id,
				partNumber,
				offset,
				size: written,
				checksum: checksumHeader ?? null,
				completedAt: new Date(),
			})
			.onConflictDoUpdate({
				target: [uploadParts.taskId, uploadParts.partNumber],
				set: {
					offset,
					size: written,
					checksum: checksumHeader ?? null,
					completedAt: new Date(),
				},
			});
		return c.json({
			uploadedBytes,
			completed: uploadedBytes >= Number(task.size),
		});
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
			const message = (error as Error).message;
			if (message === "NOT_FILE")
				return json(c, 400, "BAD_REQUEST", "该节点不是文件");
			return json(c, 404, "NOT_FOUND", "文件不存在");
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
			const message = (error as Error).message;
			if (message === "NOT_FILE")
				return json(c, 400, "BAD_REQUEST", "该节点不是文件");
			return json(c, 404, "NOT_FOUND", "文件不存在");
		}
	});

	app.get("/data/nodes/:id/thumbnail", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		const nodeId = c.req.param("id");
		const thumbnailPath = `${auth.context.storage.rootDir}/.thumbnails/${nodeId}.webp`;
		try {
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
		} catch {
			return json(c, 404, "NOT_FOUND", "缩略图不存在");
		}
	});

	app.get("/data/folders/:id/zip", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		try {
			const node = await getActiveNode(auth.context.db, c.req.param("id"));
			if (node.type !== "folder")
				return json(c, 400, "BAD_REQUEST", "该节点不是文件夹");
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
		} catch {
			return json(c, 404, "NOT_FOUND", "文件夹不存在");
		}
	});

	app.get("/data/download", async (c) => {
		const auth = await adminContext(deps, c);
		if ("error" in auth) return auth.error;
		const ids = (c.req.query("ids") ?? "").split(",").filter(Boolean);
		if (!ids.length) return json(c, 400, "BAD_REQUEST", "缺少下载项目");
		const roots = [];
		for (const id of ids) {
			const node = await getNodeById(auth.context.db, id);
			if (node && !node.deletedAt) roots.push({ id: node.id, name: node.name });
		}
		if (!roots.length) return json(c, 404, "NOT_FOUND", "下载内容不存在");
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
			const { share, node } = await resolveShareByToken(
				context,
				c.req.param("token"),
			);
			return c.json(
				{
					nodeType: node.type,
					displayName: share.displayName ?? node.name,
					requiresPassword: Boolean(share.passwordHash),
					unlocked: shareUnlocked(context, share),
					expiresAt: share.expiresAt ? share.expiresAt.toISOString() : null,
					expired: Boolean(
						share.expiresAt && share.expiresAt.getTime() <= Date.now(),
					),
				},
				200,
				shareHeaders({}),
			);
		} catch {
			return json(c, 404, "NOT_FOUND", "分享链接不存在或已失效");
		}
	});

	app.get("/data/shares/:token/nodes/:nodeId/content", async (c) => {
		const context = await createContext({ deps, context: c, cookies: [] });
		try {
			const { share } = await resolveShareByToken(
				context,
				c.req.param("token"),
			);
			if (share.expiresAt && share.expiresAt.getTime() <= Date.now()) {
				return json(c, 404, "NOT_FOUND", "分享链接已过期");
			}
			if (!shareUnlocked(context, share))
				return json(c, 403, "FORBIDDEN", "需要输入分享密码");
			const nodeId = c.req.param("nodeId");
			await assertNodeInShare(context, share, nodeId);
			void touchShare(context, share.id, "access");
			return await streamNodeContent(
				context,
				nodeId,
				"inline",
				shareHeaders({}),
				c.req.header("range"),
				c.req.header("if-none-match"),
			);
		} catch {
			return json(c, 404, "NOT_FOUND", "分享内容不存在");
		}
	});

	app.get("/data/shares/:token/nodes/:nodeId/download", async (c) => {
		const context = await createContext({ deps, context: c, cookies: [] });
		try {
			const { share } = await resolveShareByToken(
				context,
				c.req.param("token"),
			);
			if (share.expiresAt && share.expiresAt.getTime() <= Date.now()) {
				return json(c, 404, "NOT_FOUND", "分享链接已过期");
			}
			if (!shareUnlocked(context, share))
				return json(c, 403, "FORBIDDEN", "需要输入分享密码");
			const nodeId = c.req.param("nodeId");
			await assertNodeInShare(context, share, nodeId);
			void touchShare(context, share.id, "download");
			return await streamNodeContent(
				context,
				nodeId,
				"attachment",
				shareHeaders({}),
				c.req.header("range"),
				c.req.header("if-none-match"),
			);
		} catch {
			return json(c, 404, "NOT_FOUND", "分享内容不存在");
		}
	});

	app.get("/data/shares/:token/zip", async (c) => {
		const context = await createContext({ deps, context: c, cookies: [] });
		try {
			const { share, node } = await resolveShareByToken(
				context,
				c.req.param("token"),
			);
			if (share.expiresAt && share.expiresAt.getTime() <= Date.now()) {
				return json(c, 404, "NOT_FOUND", "分享链接已过期");
			}
			if (!shareUnlocked(context, share))
				return json(c, 403, "FORBIDDEN", "需要输入分享密码");
			const nodeId = c.req.query("nodeId") || node.id;
			const target = await assertNodeInShare(context, share, nodeId);
			if (target.type !== "folder")
				return json(c, 400, "BAD_REQUEST", "该分享不是文件夹");
			void touchShare(context, share.id, "download");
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
		} catch {
			return json(c, 404, "NOT_FOUND", "分享内容不存在");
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
