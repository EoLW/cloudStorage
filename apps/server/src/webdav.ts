import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import type { Context as ApiContext } from "@cloudstorage/api/context";
import { newId, writeAudit } from "@cloudstorage/api/lib/audit";
import {
	extensionOf,
	guessMimeType,
	normalizeNameKey,
	validateNodeName,
} from "@cloudstorage/api/lib/names";
import {
	assertNotDescendant,
	assertUploadAllowed,
	collectSubtreeIds,
	getChildren,
	getDefaultConnection,
} from "@cloudstorage/api/lib/nodes";
import {
	adapterForConnection,
	getConnection,
	isWriteBlocked,
	revokeSharesForNodes,
} from "@cloudstorage/api/lib/objects";
import { softDeleteNode } from "@cloudstorage/api/lib/uploads";
import {
	and,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	webdavCredentials,
} from "@cloudstorage/db";
import { generateObjectKey, verifyPasswordHash } from "@cloudstorage/storage";
import type { Hono, Context as HonoContext } from "hono";

import { createUserContext, loadApiUser } from "./context";
import { streamNodeContent } from "./data-plane";
import type { Services } from "./services";

type NodeRow = typeof driveNodes.$inferSelect;

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function rfc1123(date: Date): string {
	return date.toUTCString();
}

function hrefFor(segments: string[], isCollection = false): string {
	const base = segments.length
		? `/webdav/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`
		: "/webdav/";
	// RFC 4918 要求集合的 href 以斜杠结尾，Windows 重定向器据此判断能否展开子项。
	return isCollection && !base.endsWith("/") ? `${base}/` : base;
}

function parseSegments(pathname: string): string[] {
	const relative = pathname.replace(/^\/webdav\/?/, "");
	if (!relative) return [];
	return relative
		.split("/")
		.filter(Boolean)
		.map((segment) => decodeURIComponent(segment));
}

function unauthorized(): Response {
	return new Response("需要 WebDAV 认证", {
		status: 401,
		headers: {
			"WWW-Authenticate": 'Basic realm="CloudStorage WebDAV", charset="UTF-8"',
			"Content-Type": "text/plain; charset=utf-8",
		},
	});
}

async function authenticate(
	deps: Services,
	c: { req: { header: (name: string) => string | undefined; raw: Request } },
): Promise<{ context: ApiContext } | { error: Response }> {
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
	return { context };
}

async function resolvePath(
	context: ApiContext,
	segments: string[],
): Promise<{ node: NodeRow | null; parent: NodeRow | null }> {
	let parent: NodeRow | null = null;
	let currentId: string | null = null;
	for (const segment of segments) {
		const children = await getChildren(context.db, currentId);
		const found = children.find(
			(row) => row.nameNormalized === normalizeNameKey(segment),
		);
		if (!found) return { node: null, parent };
		parent = found;
		currentId = found.id;
	}
	return { node: parent, parent: null };
}

async function parentForSegments(
	context: ApiContext,
	segments: string[],
): Promise<{
	parent: NodeRow | null;
	name: string | null;
	existing: NodeRow | null;
}> {
	if (!segments.length) return { parent: null, name: null, existing: null };
	const name = segments[segments.length - 1] ?? "";
	const parentSegments = segments.slice(0, -1);
	const { node: parent } = await resolvePath(context, parentSegments);
	if (parentSegments.length > 0 && !parent) {
		return { parent: null, name, existing: null };
	}
	const children = await getChildren(context.db, parent?.id ?? null);
	const existing =
		children.find((row) => row.nameNormalized === normalizeNameKey(name)) ??
		null;
	return { parent, name, existing };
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

function propfindResponse(
	rows: { node: NodeRow | null; hrefSegments: string[] }[],
): string {
	const responses = rows
		.map(({ node, hrefSegments }) => {
			const isFolder = !node || node.type === "folder";
			const displayName = node?.name ?? "云端文件";
			const size = node ? Number(node.size) : 0;
			const mime =
				node?.mimeType ??
				(isFolder ? "httpd/unix-directory" : "application/octet-stream");
			const etag = node
				? `"${node.checksum ?? `${node.id}-${size}`}"`
				: `"root"`;
			const modified = node ? rfc1123(node.updatedAt) : rfc1123(new Date());
			return [
				"<D:response>",
				`<D:href>${escapeXml(hrefFor(hrefSegments, isFolder))}</D:href>`,
				"<D:propstat><D:prop>",
				`<D:displayname>${escapeXml(displayName)}</D:displayname>`,
				`<D:resourcetype>${isFolder ? "<D:collection/>" : ""}</D:resourcetype>`,
				`<D:getcontentlength>${size}</D:getcontentlength>`,
				`<D:getcontenttype>${escapeXml(mime)}</D:getcontenttype>`,
				`<D:getlastmodified>${modified}</D:getlastmodified>`,
				`<D:getetag>${escapeXml(etag)}</D:getetag>`,
				"<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>",
				"</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>",
				"</D:response>",
			].join("");
		})
		.join("");
	return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
}

async function lockResponse(
	segments: string[],
	token: string,
	timeoutSeconds: number,
): Promise<string> {
	const href = hrefFor(segments);
	return `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth><D:timeout>Second-${timeoutSeconds}</D:timeout><D:locktoken><D:href>${escapeXml(token)}</D:href></D:locktoken><D:lockroot><D:href>${escapeXml(href)}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>`;
}

async function copyNode(
	context: ApiContext,
	source: NodeRow,
	targetParentId: string | null,
	name: string,
): Promise<string> {
	const { normalized } = validateNodeName(name);
	const nodeId = newId("node");
	const now = new Date();
	await context.db.insert(driveNodes).values({
		id: nodeId,
		parentId: targetParentId,
		parentKey: targetParentId ?? "root",
		name,
		nameNormalized: normalized,
		type: source.type,
		size: Number(source.size),
		mimeType: source.mimeType,
		extension: source.extension,
		checksum: source.checksum,
		createdById: context.user?.id ?? null,
		createdByName: context.user?.name ?? null,
		updatedById: context.user?.id ?? null,
		updatedByName: context.user?.name ?? null,
		createdAt: now,
		updatedAt: now,
	});
	if (source.type === "file") {
		const placements = await context.db
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, source.id),
					eq(objectPlacements.status, "active"),
				),
			);
		for (const placement of placements) {
			const connection = await getConnection(
				context.db,
				placement.connectionId,
			);
			if (!connection) continue;
			const adapter = adapterForConnection(context, connection);
			const objectKey = generateObjectKey(source.extension);
			try {
				await adapter.copyObject(placement.objectKey, objectKey);
				await context.db.insert(objectPlacements).values({
					id: newId("plc"),
					nodeId,
					connectionId: connection.id,
					objectKey,
					size: Number(placement.size),
					checksum: placement.checksum,
					status: "active",
					createdAt: now,
					updatedAt: now,
				});
			} catch {
				// 单副本复制失败时保留逻辑节点。
			}
		}
	} else {
		const children = await getChildren(context.db, source.id);
		const used = new Set<string>();
		for (const child of children) {
			let childName = child.name;
			let index = 1;
			while (used.has(normalizeNameKey(childName))) {
				const dot = child.name.lastIndexOf(".");
				childName =
					dot > 0
						? `${child.name.slice(0, dot)} (${index})${child.name.slice(dot)}`
						: `${child.name} (${index})`;
				index += 1;
			}
			used.add(normalizeNameKey(childName));
			await copyNode(context, child, nodeId, childName);
		}
	}
	return nodeId;
}

export function registerWebdav(app: Hono, deps: Services): void {
	const handler = async (c: HonoContext) => {
		const auth = await authenticate(deps, c);
		if ("error" in auth) return auth.error;
		const context = auth.context;
		let segments: string[];
		try {
			segments = parseSegments(new URL(c.req.url).pathname);
		} catch {
			return c.text("路径不合法", 400);
		}
		if (
			segments.some((segment) => segment === ".." || segment.includes("\0"))
		) {
			return c.text("路径不合法", 400);
		}
		const method = c.req.method.toUpperCase();

		if (method === "OPTIONS") {
			return new Response(null, {
				status: 200,
				headers: {
					DAV: "1, 2",
					Allow:
						"OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE, COPY, MOVE, LOCK, UNLOCK",
					"MS-Author-Via": "DAV",
				},
			});
		}

		if (method === "PROPFIND") {
			const { node } = await resolvePath(context, segments);
			if (segments.length && !node) return c.text("资源不存在", 404);
			const depth = c.req.header("depth") ?? "1";
			const rows: { node: NodeRow | null; hrefSegments: string[] }[] = [
				{ node, hrefSegments: segments },
			];
			if (depth !== "0") {
				const children = node
					? await getChildren(context.db, node.id)
					: await getChildren(context.db, null);
				if (!node || node.type === "folder") {
					for (const child of children) {
						rows.push({ node: child, hrefSegments: [...segments, child.name] });
					}
				}
			}
			return new Response(propfindResponse(rows), {
				status: 207,
				headers: {
					"Content-Type": "application/xml; charset=utf-8",
					"X-Robots-Tag": "noindex",
				},
			});
		}

		if (method === "GET" || method === "HEAD") {
			const { node } = await resolvePath(context, segments);
			if (!node) {
				if (!segments.length) {
					return c.text(
						"这是 WebDAV 挂载地址。浏览器无法浏览 WebDAV 目录，请使用 Finder、资源管理器或第三方客户端连接。",
						405,
					);
				}
				return c.text("资源不存在", 404);
			}
			if (node.type === "folder") return c.text("不能直接读取文件夹", 405);
			try {
				const response = await streamNodeContent(
					context,
					node.id,
					"inline",
					{ "X-Robots-Tag": "noindex" },
					c.req.header("range"),
					c.req.header("if-none-match"),
				);
				if (method === "HEAD") {
					return new Response(null, {
						status: response.status,
						headers: response.headers,
					});
				}
				return response;
			} catch {
				return c.text("文件内容不存在", 404);
			}
		}

		// 以下均为写操作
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
					await lockResponse(segments, existingToken, seconds),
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
			return new Response(await lockResponse(segments, token, seconds), {
				status: 200,
				headers: {
					"Content-Type": "application/xml; charset=utf-8",
					"Lock-Token": `<${token}>`,
				},
			});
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

		if (await isWriteBlocked(context.db)) {
			return c.text("文件空间正在同步，暂时只读", 409);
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
			const { parent, name, existing } = await parentForSegments(
				context,
				segments,
			);
			if (!name) return c.text("缺少文件夹名称", 400);
			if (existing) return c.text("资源已存在", 405);
			if (segments.length > 1 && !parent) return c.text("父目录不存在", 409);
			const { normalized } = validateNodeName(name);
			const now = new Date();
			const nodeId = newId("node");
			await context.db.insert(driveNodes).values({
				id: nodeId,
				parentId: parent?.id ?? null,
				parentKey: parent?.id ?? "root",
				name,
				nameNormalized: normalized,
				type: "folder",
				size: 0,
				createdById: context.user?.id ?? null,
				createdByName: context.user?.name ?? null,
				updatedById: context.user?.id ?? null,
				updatedByName: context.user?.name ?? null,
				createdAt: now,
				updatedAt: now,
			});
			await writeAudit(context, {
				action: "webdav.write",
				resourceType: "node",
				resourceId: nodeId,
				metadata: { method, path: hrefFor(segments), name },
			});
			return new Response(null, { status: 201 });
		}

		if (method === "PUT") {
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
			const { normalized } = validateNodeName(name);
			const contentLength = Number(c.req.header("content-length") ?? 0);
			if (!c.req.raw.body) return c.text("缺少请求体", 400);
			const connection = await getDefaultConnection(context.db);
			if (!connection) return c.text("尚未配置默认存储连接", 500);
			await assertUploadAllowed(context.db, {
				connectionId: connection.id,
				size: contentLength,
			});
			if (existing) await softDeleteNode(context, existing.id);
			const adapter = adapterForConnection(context, connection);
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
			const nodeId = newId("node");
			const now = new Date();
			try {
				await context.db.transaction(async (tx) => {
					await tx.insert(driveNodes).values({
						id: nodeId,
						parentId: parent?.id ?? null,
						parentKey: parent?.id ?? "root",
						name,
						nameNormalized: normalized,
						type: "file",
						size: finalSize,
						mimeType: guessMimeType(name),
						extension: extensionOf(name),
						checksum,
						createdById: context.user?.id ?? null,
						createdByName: context.user?.name ?? null,
						updatedById: context.user?.id ?? null,
						updatedByName: context.user?.name ?? null,
						createdAt: now,
						updatedAt: now,
					});
					await tx.insert(objectPlacements).values({
						id: newId("plc"),
						nodeId,
						connectionId: connection.id,
						objectKey,
						size: finalSize,
						checksum,
						status: "active",
						createdAt: now,
						updatedAt: now,
					});
				});
			} catch (error) {
				await adapter.deleteObject(objectKey).catch(() => undefined);
				return c.text(`保存文件失败：${(error as Error).message}`, 500);
			}
			await writeAudit(context, {
				action: "webdav.write",
				resourceType: "node",
				resourceId: nodeId,
				metadata: { method, path: hrefFor(segments), size: finalSize },
			});
			return new Response(null, { status: existing ? 204 : 201 });
		}

		if (method === "DELETE") {
			const { node } = await resolvePath(context, segments);
			if (!node) return c.text("资源不存在", 404);
			const subtree = await collectSubtreeIds(context.db, [node.id]);
			const now = new Date();
			await context.db
				.update(driveNodes)
				.set({ deletedAt: now, trashBatchId: newId("trash"), updatedAt: now })
				.where(inArray(driveNodes.id, subtree));
			await revokeSharesForNodes(context.db, subtree);
			await writeAudit(context, {
				action: "webdav.write",
				resourceType: "node",
				resourceId: node.id,
				metadata: { method, path: hrefFor(segments), name: node.name },
			});
			return new Response(null, { status: 204 });
		}

		// COPY / MOVE
		const destinationHeader = c.req.header("destination");
		if (!destinationHeader) return c.text("缺少 Destination", 400);
		let destinationSegments: string[];
		try {
			const url = new URL(destinationHeader, c.req.url);
			if (!url.pathname.startsWith("/webdav"))
				return c.text("Destination 不在 WebDAV 根下", 400);
			destinationSegments = parseSegments(url.pathname);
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
		if (method === "MOVE") {
			await assertNotDescendant(
				context.db,
				source.id,
				destination.parent?.id ?? null,
			);
		}
		const overwrite = (c.req.header("overwrite") ?? "T").toUpperCase() !== "F";
		if (destination.existing && !overwrite) return c.text("目标已存在", 412);
		if (destination.existing)
			await softDeleteNode(context, destination.existing.id);
		const { normalized: destinationNormalized } = validateNodeName(
			destination.name,
		);

		if (method === "MOVE") {
			if (destination.parent?.id === source.id)
				return c.text("不能移动到自身", 409);
			await context.db
				.update(driveNodes)
				.set({
					parentId: destination.parent?.id ?? null,
					parentKey: destination.parent?.id ?? "root",
					name: destination.name,
					nameNormalized: destinationNormalized,
					updatedById: context.user?.id ?? null,
					updatedByName: context.user?.name ?? null,
					updatedAt: new Date(),
				})
				.where(eq(driveNodes.id, source.id));
			await writeAudit(context, {
				action: "webdav.write",
				resourceType: "node",
				resourceId: source.id,
				metadata: {
					method,
					from: hrefFor(segments),
					to: hrefFor(destinationSegments),
				},
			});
			return new Response(null, { status: destination.existing ? 204 : 201 });
		}

		const copiedId = await copyNode(
			context,
			source,
			destination.parent?.id ?? null,
			destination.name,
		);
		await writeAudit(context, {
			action: "webdav.write",
			resourceType: "node",
			resourceId: copiedId,
			metadata: {
				method,
				from: hrefFor(segments),
				to: hrefFor(destinationSegments),
			},
		});
		return new Response(null, { status: destination.existing ? 204 : 201 });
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
