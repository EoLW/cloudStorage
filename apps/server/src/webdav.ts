import { createFileSpace } from "@cloudstorage/api/file-space";
import { writeAudit } from "@cloudstorage/api/lib/audit";
import {
	createWebdavProtocolHandler,
	resolveForwardedPrefix,
	type WebdavRequestContext,
} from "@cloudstorage/api/webdav";
import { eq, webdavCredentials } from "@cloudstorage/db";
import { verifyPasswordHash } from "@cloudstorage/storage";
import type { Hono, Context as HonoContext } from "hono";

import { createUserContext, loadApiUser } from "./context";
import { streamNodeContent } from "./data-plane";
import type { Services } from "./services";
import { createWebdavLockStore } from "./webdav-lock-store";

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

export function registerWebdav(app: Hono, deps: Services): void {
	// 锁存储由接入层构造：有 ioredis 客户端走 Lua 原子实现，仅剩 RedisPort 时回退；
	// 两者皆空则为 null，后续锁/写操作按既有文案返回 500，不静默放行。
	const lockStore = createWebdavLockStore(deps);
	// 协议模块（含 11 个方法）只依赖端口：文件空间工厂、审计、锁存储与流式读取都由接入层注入。
	const protocol = createWebdavProtocolHandler({
		lockStore,
		createFileSpace: (context) => createFileSpace(context),
		audit: (context, entry) => writeAudit(context, entry),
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
		// 认证、凭据与路由注册留在接入层；方法分派与协议语义全部交给协议模块。
		return protocol(c.req.raw, auth.context);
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
