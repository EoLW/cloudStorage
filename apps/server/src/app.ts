import { stat } from "node:fs/promises";

import { handleMcpRequest } from "@cloudstorage/api/mcp";
import { appRouter } from "@cloudstorage/api/routers/index";
import {
	applyCookieSecure,
	resolveAllowedOrigin,
	resolveCookieSecure,
} from "@cloudstorage/auth";
import { sql } from "@cloudstorage/db";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { OpenAPIReferencePlugin } from "@orpc/openapi/plugins";
import { onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";

import { createContext, createRequestContext } from "./context";
import { registerDataPlane } from "./data-plane";
import type { Services } from "./services";
import { registerWebdav } from "./webdav";

export type AppDependencies = Services;

export function createApp(deps: Services) {
	const app = new Hono();

	app.use("*", logger());
	app.use("*", async (c, next) => {
		const requestId = c.req.header("x-request-id") ?? crypto.randomUUID();
		c.header("x-request-id", requestId);
		c.header("X-Content-Type-Options", "nosniff");
		c.header("Referrer-Policy", "strict-origin-when-cross-origin");
		c.header("X-Frame-Options", "SAMEORIGIN");
		await next();
	});

	const corsOptions = {
		origin: (origin: string) =>
			resolveAllowedOrigin(origin, deps.env.CORS_ORIGIN) ?? "",
		allowMethods: [
			"GET",
			"POST",
			"PUT",
			"PATCH",
			"DELETE",
			"OPTIONS",
			"HEAD",
			"PROPFIND",
			"MKCOL",
			"COPY",
			"MOVE",
			"LOCK",
			"UNLOCK",
		],
		allowHeaders: [
			"Content-Type",
			"Authorization",
			"X-Request-Id",
			"X-Chunk-Checksum",
			"X-Upload-Lease",
			"Range",
			"If-None-Match",
			"If-Range",
			"If",
			"Depth",
			"Destination",
			"Overwrite",
			"Lock-Token",
			"Timeout",
		],
		exposeHeaders: [
			"Content-Range",
			"Accept-Ranges",
			"ETag",
			"Content-Disposition",
			"X-Request-Id",
			"Lock-Token",
			"DAV",
		],
		credentials: true,
		maxAge: 86400,
	} satisfies Parameters<typeof cors>[0];

	app.use("/rpc/*", cors(corsOptions));
	app.use("/api-reference/*", cors(corsOptions));
	app.use("/data/*", cors(corsOptions));

	registerDataPlane(app, deps);

	registerWebdav(app, deps);

	app.use(
		"/mcp",
		cors({
			origin: corsOptions.origin,
			allowMethods: ["POST", "OPTIONS"],
			allowHeaders: [
				"Authorization",
				"Content-Type",
				"Accept",
				"Mcp-Protocol-Version",
				"Mcp-Session-Id",
				"Last-Event-ID",
				"X-Request-Id",
			],
			exposeHeaders: [
				"Mcp-Protocol-Version",
				"Mcp-Session-Id",
				"WWW-Authenticate",
				"X-Request-Id",
			],
			maxAge: corsOptions.maxAge,
		}),
	);
	app.all("/mcp", (c) => {
		const origin = c.req.header("Origin");
		if (origin !== undefined && !corsOptions.origin(origin)) {
			return c.json({ message: "不允许该来源访问 MCP" }, 403);
		}
		return handleMcpRequest(c.req.raw, createRequestContext(deps, c));
	});

	app.get("/health", async (c) => {
		const database = await Promise.race([
			deps.db
				.execute(sql`select 1`)
				.then(() => true)
				.catch(() => false),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
		]);
		const redis = await Promise.race([
			(deps.redis ? deps.redis.ping() : Promise.resolve(false)).catch(
				() => false,
			),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3000)),
		]);
		const queue = await deps.queue.health().catch(() => false);
		const storage = await stat(deps.storage.rootDir)
			.then((value) => value.isDirectory())
			.catch(() => false);
		const ok = database && redis && storage && queue;
		return c.json(
			{ status: ok ? "ok" : "degraded", database, redis, storage, queue },
			ok ? 200 : 503,
		);
	});

	const rpcHandler = new RPCHandler(appRouter, {
		interceptors: [
			onError((error, options) => {
				const requestId = options.context?.requestId;
				console.error(`[rpc] 请求失败 requestId=${requestId ?? "-"}`, error);
			}),
		],
	});

	const openApiHandler = new OpenAPIHandler(appRouter, {
		plugins: [
			new OpenAPIReferencePlugin({
				schemaConverters: [new ZodToJsonSchemaConverter()],
			}),
		],
		interceptors: [
			onError((error, options) => {
				const requestId = options.context?.requestId;
				console.error(
					`[openapi] 请求失败 requestId=${requestId ?? "-"}`,
					error,
				);
			}),
		],
	});

	app.use("/*", async (c, next) => {
		const cookies: string[] = [];
		const context = await createContext({ deps, context: c, cookies });
		const secureCookies = resolveCookieSecure(
			c.req.raw,
			deps.env.COOKIE_SECURE,
		);

		const rpcResult = await rpcHandler.handle(c.req.raw, {
			prefix: "/rpc",
			context,
		});
		if (rpcResult.matched) {
			return withCookies(rpcResult.response, cookies, secureCookies);
		}

		const openApiResult = await openApiHandler.handle(c.req.raw, {
			prefix: "/api-reference",
			context,
		});
		if (openApiResult.matched) {
			return withCookies(openApiResult.response, cookies, secureCookies);
		}

		await next();
	});

	app.get("/", (c) => c.text("OK"));

	app.notFound((c) =>
		c.json({ error: "NOT_FOUND", message: "接口不存在" }, 404),
	);

	app.onError((error, c) => {
		const requestId = c.req.header("x-request-id") ?? "-";
		console.error(`[http] 未处理错误 requestId=${requestId}`, error);
		return c.json(
			{
				error: "INTERNAL_SERVER_ERROR",
				message: "服务器处理请求失败，请稍后重试",
				requestId,
			},
			500,
		);
	});

	return app;
}

function withCookies(
	response: Response,
	cookies: string[],
	secure: boolean,
): Response {
	if (!cookies.length) return response;
	const headers = new Headers(response.headers);
	for (const cookie of cookies) {
		const normalized = applyCookieSecure(cookie, secure);
		if (normalized) headers.append("set-cookie", normalized);
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
