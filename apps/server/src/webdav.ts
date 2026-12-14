import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import type { Context as ApiContext } from "@cloudstorage/api/context";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { writeAudit } from "@cloudstorage/api/lib/audit";
import {
	extensionOf,
	guessMimeType,
	normalizeNameKey,
	validateNodeName,
} from "@cloudstorage/api/lib/names";
import {
	assertUploadAllowed,
	getDefaultConnection,
} from "@cloudstorage/api/lib/nodes";
import {
	buildLockResponse,
	createWebdavProtocolHandler,
	hasInvalidWebdavSegments,
	hrefFor,
	parentForSegments,
	parseDestinationSegments,
	parseSegments,
	resolveForwardedPrefix,
	resolvePath,
	type WebdavRequestContext,
} from "@cloudstorage/api/webdav";
import { eq, webdavCredentials } from "@cloudstorage/db";
import { generateObjectKey, verifyPasswordHash } from "@cloudstorage/storage";
import { ORPCError } from "@orpc/server";
import type { Hono, Context as HonoContext } from "hono";

import { createUserContext, loadApiUser } from "./context";
import { streamNodeContent } from "./data-plane";
import type { Services } from "./services";

// 兼容契约：既有单测直接 import 该辅助；实现已迁入协议模块，这里保留再导出。
export { resolveForwardedPrefix };

function unauthorized(): Response {
	return new Response("需要 WebDAV 认证", {
		status: 401,
		headers: {
			"WWW-Authenticate": 'Basic realm="CloudStorage WebDAV", charset="UTF-8"',
			"Content-Type": "text/plain; charset=utf-8",
		},
	});
}

function mapOrpcErrorToResponse(c: HonoContext, error: unknown): Response {
	if (error instanceof ORPCError) {
		switch (error.code) {
			case "BAD_REQUEST":
				return c.text(error.message, 400);
			case "UNAUTHORIZED":
				return unauthorized();
			case "FORBIDDEN":
				return c.text(error.message, 403);
			case "NOT_FOUND":
				return c.text(error.message, 404);
			case "CONFLICT":
				return c.text(error.message, 409);
			case "TOO_MANY_REQUESTS":
				return c.text(error.message, 429);
			default:
				return c.text(error.message || "服务器内部错误", 500);
		}
	}
	return c.text(
		error instanceof Error && error.message ? error.message : "服务器内部错误",
		500,
	);
}

async function authenticate(
	deps: Services,
	c: { req: { header: (name: string) => string | undefined; raw: Request } },
): Promise<{ context: WebdavRequestContext } | { error: Response }> {
	const header = c.req.header("authorization");
	if (!header?.startsWith("Basic ")) return { error: unauthorized() };
	let decoded: string;
	try {
		decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
	} catch {
		return { error: unauthorized() };
	}
	const separator = decoded.indexOf(":");
	if (separator < 0) return { error: unauthorized() };
	// Windows 重定向器有时会把服务器名当域前缀拼进用户名（如 localhost\dav_xxx）。
	const rawUsername = decoded.slice(0, separator);
	const username = rawUsername.includes("\\")
		? rawUsername.slice(rawUsername.lastIndexOf("\\") + 1)
		: rawUsername;
	if (!username) return { error: unauthorized() };
	const password = decoded.slice(separator + 1);
	const rows = await deps.db
		.select()
		.from(webdavCredentials)
		.where(eq(webdavCredentials.username, username))
		.limit(1);
	const credential = rows[0];
	if (!credential || credential.revokedAt) return { error: unauthorized() };
	if (!(await verifyPasswordHash(password, credential.passwordHash))) {
		return { error: unauthorized() };
	}
	const user = await loadApiUser(deps, credential.userId);
	if (!user || user.disabled) return { error: unauthorized() };
	await deps.db
		.update(webdavCredentials)
		.set({ lastUsedAt: new Date() })
		.where(eq(webdavCredentials.id, credential.id));
	const context = createUserContext({
		deps,
		user,
		headers: c.req.raw.headers,
		ip: c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "127.0.0.1",
		requestId: c.req.header("x-request-id") ?? crypto.randomUUID(),
	});
	return { context: { ...context, user } };
}

function lockKey(segments: string[]): string {
	return `webdav:lock:${segments.map((segment) => segment.toLowerCase()).join("/")}`;
}

async function redisAvailable(context: ApiContext): Promise<boolean> {
	if (!context.redis) return false;
	return context.redis.ping();
}

async function checkLock(
	context: ApiContext,
	segments: string[],
	ifHeader?: string,
	lockToken?: string,
): Promise<{ locked: boolean; token?: string; unavailable?: boolean }> {
	if (!context.redis) return { locked: false, unavailable: true };
	try {
		const provided = `${ifHeader ?? ""} ${lockToken ?? ""}`;
		for (let depth = segments.length; depth >= 0; depth -= 1) {
			const token = await context.redis.get(lockKey(segments.slice(0, depth)));
			if (!token) continue;
			if (
				provided.includes(token) ||
				provided.includes(token.replace("opaquelocktoken:", ""))
			) {
				continue;
			}
			return { locked: true, token };
		}
		return { locked: false };
	} catch {
		return { locked: false, unavailable: true };
	}
}

export function registerWebdav(app: Hono, deps: Services): void {
	const protocol = createWebdavProtocolHandler({
		streamFile: ({
			context,
			nodeId,
			mode,
			extraHeaders,
			rangeHeader,
			ifNoneMatch,
		}) =>
			streamNodeContent(
				context,
				nodeId,
				mode,
				extraHeaders,
				rangeHeader,
				ifNoneMatch,
			),
	});
	const handler = async (c: HonoContext) => {
		const auth = await authenticate(deps, c);
		if ("error" in auth) return auth.error;
		const context = auth.context;
		const method = c.req.method.toUpperCase();

		// 只读方法交给协议模块；认证、凭据与路由注册留在接入层。
		if (
			method === "OPTIONS" ||
			method === "PROPFIND" ||
			method === "GET" ||
			method === "HEAD"
		) {
			return protocol(c.req.raw, context);
		}

		// 以下为尚未迁入协议模块的写与锁方法（03-05 迁移）。
		const forwardedPrefix = resolveForwardedPrefix(
			c.req.header("x-forwarded-prefix"),
		);
		let segments: string[];
		try {
			segments = parseSegments(new URL(c.req.url).pathname);
		} catch {
			return c.text("路径不合法", 400);
		}
		if (hasInvalidWebdavSegments(segments)) {
			return c.text("路径不合法", 400);
		}
		if (method === "LOCK") {
			if (!(await redisAvailable(context))) {
				return c.text("Redis 不可用，无法提供 WebDAV 锁", 500);
			}
			const timeoutHeader = c.req.header("timeout") ?? "";
			const seconds = Math.min(
				3600,
				Math.max(60, Number(/Second-(\d+)/.exec(timeoutHeader)?.[1] ?? 1800)),
			);
			const ifHeader = c.req.header("if");
			const ancestor = await checkLock(context, segments, ifHeader);
			if (ancestor.unavailable)
				return c.text("Redis 不可用，无法提供 WebDAV 锁", 500);
			if (ancestor.locked) return c.text("资源已被锁定", 423);
			const existingToken = await context.redis
				?.get(lockKey(segments))
				.catch(() => null);
			if (existingToken) {
				if (!ifHeader?.includes(existingToken))
					return c.text("资源已被锁定", 423);
				await context.redis?.set(lockKey(segments), existingToken, {
					px: seconds * 1000,
				});
				return new Response(
					buildLockResponse(segments, existingToken, seconds, forwardedPrefix),
					{
						status: 200,
						headers: {
							"Content-Type": "application/xml; charset=utf-8",
							"Lock-Token": `<${existingToken}>`,
						},
					},
				);
			}
			const token = `opaquelocktoken:${crypto.randomUUID()}`;
			const acquired = await context.redis?.setNx(
				lockKey(segments),
				token,
				seconds * 1000,
			);
			if (!acquired) return c.text("资源已被锁定", 423);
			return new Response(
				buildLockResponse(segments, token, seconds, forwardedPrefix),
				{
					status: 200,
					headers: {
						"Content-Type": "application/xml; charset=utf-8",
						"Lock-Token": `<${token}>`,
					},
				},
			);
		}

		if (method === "UNLOCK") {
			if (!(await redisAvailable(context))) {
				return c.text("Redis 不可用，无法释放 WebDAV 锁", 500);
			}
			const lockToken = c.req.header("lock-token")?.replace(/[<>]/g, "");
			if (!lockToken) return c.text("缺少 Lock-Token", 400);
			const current = await context.redis
				?.get(lockKey(segments))
				.catch(() => null);
			if (!current || current !== lockToken) return c.text("锁令牌不匹配", 409);
			await context.redis?.del(lockKey(segments));
			return new Response(null, { status: 204 });
		}

		if (
			method !== "PUT" &&
			method !== "MKCOL" &&
			method !== "DELETE" &&
			method !== "COPY" &&
			method !== "MOVE"
		) {
			return c.text("不支持的 WebDAV 方法", 405);
		}

		const fileSpace = createFileSpace(context);
		if (!(await fileSpace.isWritable())) {
			return c.text("文件空间正在同步，暂时处于只读状态", 403);
		}

		if (!(await redisAvailable(context))) {
			return c.text("Redis 不可用，无法安全执行 WebDAV 写操作", 500);
		}
		const lock = await checkLock(
			context,
			segments,
			c.req.header("if"),
			c.req.header("lock-token"),
		);
		if (lock.unavailable)
			return c.text("Redis 不可用，无法校验 WebDAV 锁", 500);
		if (lock.locked) return c.text("资源已被锁定", 423);

		if (method === "MKCOL") {
			try {
				const { parent, name, existing } = await parentForSegments(
					context,
					segments,
				);
				if (!name) return c.text("缺少文件夹名称", 400);
				if (existing) return c.text("资源已存在", 405);
				if (segments.length > 1 && !parent) return c.text("父目录不存在", 409);
				const created = await fileSpace.createFolder({
					parentId: parent?.id ?? null,
					name,
					actorId: context.user?.id ?? null,
					actorName: context.user?.name ?? null,
				});
				await writeAudit(context, {
					action: "webdav.write",
					resourceType: "node",
					resourceId: created.id,
					metadata: { method, path: hrefFor(segments), name: created.name },
				});
				return new Response(null, { status: 201 });
			} catch (error) {
				return mapOrpcErrorToResponse(c, error);
			}
		}

		if (method === "PUT") {
			try {
				const { parent, name, existing } = await parentForSegments(
					context,
					segments,
				);
				if (!name) return c.text("缺少文件名", 400);
				if (existing?.type === "folder") return c.text("目标是一个文件夹", 405);
				if (segments.length > 1 && !parent) return c.text("父目录不存在", 409);
				const ifMatch = c.req.header("if-match");
				const ifNoneMatch = c.req.header("if-none-match");
				if (ifNoneMatch === "*" && existing) return c.text("目标已存在", 412);
				if (ifMatch) {
					if (!existing) return c.text("目标不存在", 412);
					const currentEtag = `"${existing.checksum ?? `${existing.id}-${existing.size}`}"`;
					if (ifMatch !== "*" && ifMatch !== currentEtag) {
						return c.text("版本已变化，请刷新后重试", 412);
					}
				}
				validateNodeName(name);
				const contentLength = Number(c.req.header("content-length") ?? 0);
				if (!c.req.raw.body) return c.text("缺少请求体", 400);
				const connection = await getDefaultConnection(context.db);
				if (!connection) return c.text("尚未配置默认存储连接", 500);
				await assertUploadAllowed(context.db, {
					connectionId: connection.id,
					size: contentLength,
				});
				const adapter = context.storage.adapterFor(connection);
				const objectKey = generateObjectKey(extensionOf(name));
				const hash = createHash("sha256");
				let written = 0;
				const meter = new Transform({
					transform(chunk: Buffer, _encoding, callback) {
						written += chunk.length;
						hash.update(chunk);
						callback(null, chunk);
					},
				});
				try {
					await adapter.putObject(
						objectKey,
						Readable.fromWeb(c.req.raw.body as never).pipe(meter),
						{
							contentType: guessMimeType(name),
							contentLength: contentLength > 0 ? contentLength : null,
						},
					);
				} catch (error) {
					await adapter.deleteObject(objectKey).catch(() => undefined);
					return c.text(`写入对象失败：${(error as Error).message}`, 500);
				}
				const finalSize = contentLength > 0 ? contentLength : written;
				const checksum = hash.digest("hex");
				const committed = await fileSpace.commitFile({
					parentId: parent?.id ?? null,
					name,
					mimeType: guessMimeType(name),
					conflict: "overwrite",
					source: {
						kind: "object",
						connectionId: connection.id,
						objectKey,
						size: finalSize,
						checksum,
					},
					actorId: context.user?.id ?? null,
					actorName: context.user?.name ?? null,
				});
				if (committed.skipped) return c.text("文件保存失败", 500);
				await writeAudit(context, {
					action: "webdav.write",
					resourceType: "node",
					resourceId: committed.node.id,
					metadata: { method, path: hrefFor(segments), size: finalSize },
				});
				return new Response(null, { status: existing ? 204 : 201 });
			} catch (error) {
				return mapOrpcErrorToResponse(c, error);
			}
		}

		if (method === "DELETE") {
			try {
				const { node } = await resolvePath(context, segments);
				if (!node) return c.text("资源不存在", 404);
				await fileSpace.moveToTrash({
					nodeIds: [node.id],
					actorId: context.user?.id ?? null,
					actorName: context.user?.name ?? null,
				});
				await writeAudit(context, {
					action: "webdav.write",
					resourceType: "node",
					resourceId: node.id,
					metadata: { method, path: hrefFor(segments), name: node.name },
				});
				return new Response(null, { status: 204 });
			} catch (error) {
				return mapOrpcErrorToResponse(c, error);
			}
		}

		// COPY / MOVE
		try {
			const destinationHeader = c.req.header("destination");
			if (!destinationHeader) return c.text("缺少 Destination", 400);
			let destinationSegments: string[];
			try {
				const url = new URL(destinationHeader, c.req.url);
				const parsed = parseDestinationSegments(url.pathname, forwardedPrefix);
				if (!parsed) return c.text("Destination 不在 WebDAV 根下", 400);
				destinationSegments = parsed;
			} catch {
				return c.text("Destination 不合法", 400);
			}
			if (!destinationSegments.length) return c.text("Destination 不合法", 400);
			const { node: source } = await resolvePath(context, segments);
			if (!source) return c.text("资源不存在", 404);
			const destination = await parentForSegments(context, destinationSegments);
			if (!destination.name) return c.text("Destination 不合法", 400);
			if (destinationSegments.length > 1 && !destination.parent) {
				return c.text("目标父目录不存在", 409);
			}
			const overwrite =
				(c.req.header("overwrite") ?? "T").toUpperCase() !== "F";
			if (destination.existing && !overwrite) return c.text("目标已存在", 412);

			if (method === "MOVE") {
				const samePrefix =
					destinationSegments.length >= segments.length &&
					segments.every(
						(segment, index) =>
							normalizeNameKey(segment) ===
							normalizeNameKey(destinationSegments[index] ?? ""),
					);
				if (samePrefix) {
					if (destinationSegments.length === segments.length) {
						return c.text("源路径与目标路径相同", 403);
					}
					return c.text("不能把文件夹移动到自身子目录中", 409);
				}
				const moved = await fileSpace.move({
					nodeIds: [source.id],
					targetParentId: destination.parent?.id ?? null,
					newName: destination.name,
					overwrite,
					actorId: context.user?.id ?? null,
					actorName: context.user?.name ?? null,
				});
				await writeAudit(context, {
					action: "webdav.write",
					resourceType: "node",
					resourceId: moved.moved[0]?.id ?? source.id,
					metadata: {
						method,
						from: hrefFor(segments),
						to: hrefFor(destinationSegments),
					},
				});
				return new Response(null, { status: destination.existing ? 204 : 201 });
			}

			const copied = await fileSpace.copy({
				nodeIds: [source.id],
				targetParentId: destination.parent?.id ?? null,
				newName: destination.name,
				conflict: overwrite ? "overwrite" : "fail",
				actorId: context.user?.id ?? null,
				actorName: context.user?.name ?? null,
			});
			await writeAudit(context, {
				action: "webdav.write",
				resourceType: "node",
				resourceId: copied.copied[0]?.id ?? source.id,
				metadata: {
					method,
					from: hrefFor(segments),
					to: hrefFor(destinationSegments),
				},
			});
			return new Response(null, { status: destination.existing ? 204 : 201 });
		} catch (error) {
			return mapOrpcErrorToResponse(c, error);
		}
	};

	app.on(
		[
			"OPTIONS",
			"PROPFIND",
			"MKCOL",
			"GET",
			"HEAD",
			"PUT",
			"DELETE",
			"COPY",
			"MOVE",
			"LOCK",
			"UNLOCK",
		],
		"/webdav",
		handler,
	);
	app.on(
		[
			"OPTIONS",
			"PROPFIND",
			"MKCOL",
			"GET",
			"HEAD",
			"PUT",
			"DELETE",
			"COPY",
			"MOVE",
			"LOCK",
			"UNLOCK",
		],
		"/webdav/*",
		handler,
	);
}
