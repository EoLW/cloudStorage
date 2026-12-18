import { readFileSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	GET as routeGet,
	POST as routePost,
} from "../src/app/api/[[...path]]/route";
import {
	buildUpstreamTargetUrl,
	forwardApiRequest,
	resolveApiInternalUrl,
	rewriteWebdavDestinationHeader,
} from "../src/lib/api-proxy";
import { proxy as protocolProxy, config as proxyConfig } from "../src/proxy";

describe("api-proxy unit helpers", () => {
	it("resolves API_INTERNAL_URL with trailing slash stripped or falls back to PORT", () => {
		expect(
			resolveApiInternalUrl({
				API_INTERNAL_URL: "  http://10.0.0.5:4000/  ",
				PORT: "3000",
			}),
		).toBe("http://10.0.0.5:4000");

		expect(
			resolveApiInternalUrl({
				API_INTERNAL_URL: "   ",
				CLOUDSTORAGE_API_PORT: "54364",
				PORT: "54365",
			}),
		).toBe("http://127.0.0.1:54364");

		expect(
			resolveApiInternalUrl({
				CLOUDSTORAGE_API_PORT: "54364",
				PORT: "54365",
			}),
		).toBe("http://127.0.0.1:54364");

		expect(
			resolveApiInternalUrl({
				API_INTERNAL_URL: "   ",
				PORT: "3100",
			}),
		).toBe("http://127.0.0.1:3100");

		expect(resolveApiInternalUrl({})).toBe("http://127.0.0.1:3000");
	});

	it("strips /api prefix and preserves path, trailing slash, and query string", () => {
		expect(
			buildUpstreamTargetUrl(
				"http://localhost:3001/api",
				"http://127.0.0.1:3000",
			).toString(),
		).toBe("http://127.0.0.1:3000/");

		expect(
			buildUpstreamTargetUrl(
				"http://localhost:3001/api/",
				"http://127.0.0.1:3000",
			).toString(),
		).toBe("http://127.0.0.1:3000/");

		expect(
			buildUpstreamTargetUrl(
				"http://localhost:3001/api/rpc/auth.session?foo=1&bar=2",
				"http://127.0.0.1:3000",
			).toString(),
		).toBe("http://127.0.0.1:3000/rpc/auth.session?foo=1&bar=2");

		expect(
			buildUpstreamTargetUrl(
				"http://localhost:3001/api/webdav/dir/",
				"http://127.0.0.1:3000",
			).toString(),
		).toBe("http://127.0.0.1:3000/webdav/dir/");

		expect(
			buildUpstreamTargetUrl(
				"http://localhost:3001/webdav/dir/",
				"http://127.0.0.1:3000",
			).toString(),
		).toBe("http://127.0.0.1:3000/webdav/dir/");
	});

	it("rewrites WebDAV Destination header from /api/webdav to /webdav and leaves invalid or unrelated values intact", () => {
		expect(
			rewriteWebdavDestinationHeader(
				"http://localhost:3001/api/webdav/folder/target.txt",
				"http://localhost:3001",
			),
		).toBe("http://localhost:3001/webdav/folder/target.txt");

		expect(
			rewriteWebdavDestinationHeader(
				"http://localhost:3001/api/webdav",
				"http://localhost:3001",
			),
		).toBe("http://localhost:3001/webdav");

		expect(
			rewriteWebdavDestinationHeader(
				"/api/webdav/sub/%E4%B8%AD%E6%96%87.txt?v=1",
				"http://localhost:3001",
			),
		).toBe("/webdav/sub/%E4%B8%AD%E6%96%87.txt?v=1");

		expect(
			rewriteWebdavDestinationHeader("/api/webdav", "http://localhost:3001"),
		).toBe("/webdav");

		expect(
			rewriteWebdavDestinationHeader(
				"http://localhost:3001/webdav/direct.txt",
				"http://localhost:3001",
			),
		).toBe("http://localhost:3001/webdav/direct.txt");

		expect(
			rewriteWebdavDestinationHeader(
				"http://localhost:3001/other/path",
				"http://localhost:3001",
			),
		).toBe("http://localhost:3001/other/path");

		expect(
			rewriteWebdavDestinationHeader(
				"http://[bad-url",
				"http://localhost:3001",
			),
		).toBe("http://[bad-url");
	});

	it.each([
		["^~ /mcp", "http://127.0.0.1:3000"],
		["= /api/mcp", "http://127.0.0.1:3000/mcp"],
	])(
		"生产 Nginx 的 %s 直通后端 /mcp 并关闭双向缓冲和压缩",
		(location, upstream) => {
			const deployment = readFileSync(
				new URL("../../../docs/deployment.md", import.meta.url),
				"utf8",
			);
			const block = deployment
				.split(`location ${location} {`)[1]
				?.split("}")[0];
			expect(block).toBeDefined();
			expect(block).toContain(`proxy_pass ${upstream};`);
			expect(block).toContain("proxy_buffering off;");
			expect(block).toContain("proxy_request_buffering off;");
			expect(block).toContain("gzip off;");
			expect(block).toContain("proxy_set_header Accept-Encoding identity;");
		},
	);

	it.each(["/mcp", "/api/mcp"])(
		"%s 在上游结束前即可读到首个 SSE 事件",
		async (path) => {
			const finish = Promise.withResolvers<void>();
			const first = new TextEncoder().encode('data: {"id":1}\n\n');
			const last = new TextEncoder().encode('data: {"id":2}\n\n');
			const stream = new ReadableStream<Uint8Array>({
				async start(controller) {
					controller.enqueue(first);
					await finish.promise;
					controller.enqueue(last);
					controller.close();
				},
			});
			const response = await forwardApiRequest(
				new Request(`http://localhost:3001${path}`),
				{
					fetchImpl: (async () =>
						new Response(stream, {
							headers: { "content-type": "text/event-stream" },
						})) as unknown as typeof globalThis.fetch,
				},
			);
			const reader = response.body?.getReader();
			try {
				expect(await reader?.read()).toEqual({ done: false, value: first });
			} finally {
				finish.resolve();
			}
			expect(await reader?.read()).toEqual({ done: false, value: last });
			expect((await reader?.read())?.done).toBe(true);
		},
	);

	it("仅拦截 WebDAV 和 MCP 的两组协议入口", () => {
		expect(proxyConfig.matcher).toEqual([
			"/webdav",
			"/webdav/:path*",
			"/api/webdav",
			"/api/webdav/:path*",
			"/mcp",
			"/api/mcp",
		]);
	});
});

describe("api-proxy HTTP integration", () => {
	let server: ReturnType<typeof createServer>;
	let upstreamBaseUrl = "";

	beforeAll(async () => {
		const payloadBytes = Buffer.from("0123456789ABCDEF");
		server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");

			if (url.pathname === "/mcp") {
				res.setHeader("mcp-session-id", "server-session");
				res.setHeader("content-type", "text/event-stream");
				let body = "";
				for await (const chunk of req) body += chunk;
				res.write(
					JSON.stringify({ path: req.url, headers: req.headers, body }),
				);
				res.end();
				return;
			}

			if (url.pathname === "/echo-headers") {
				res.statusCode = 200;
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						method: req.method,
						path: url.pathname + url.search,
						headers: req.headers,
					}),
				);
				return;
			}

			if (url.pathname === "/upload-large" && req.method === "POST") {
				const chunks: Buffer[] = [];
				for await (const chunk of req) {
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				}
				const total = Buffer.concat(chunks);
				res.statusCode = 200;
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						receivedBytes: total.length,
						contentLengthHeader: req.headers["content-length"] ?? null,
						firstByte: total[0] ?? null,
						lastByte: total[total.length - 1] ?? null,
					}),
				);
				return;
			}

			if (url.pathname === "/range-file") {
				const range = req.headers.range;
				if (range === "bytes=2-5") {
					const slice = payloadBytes.subarray(2, 6);
					res.statusCode = 206;
					res.setHeader("content-type", "application/octet-stream");
					res.setHeader("content-range", `bytes 2-5/${payloadBytes.length}`);
					res.setHeader("accept-ranges", "bytes");
					res.setHeader("content-length", String(slice.length));
					if (req.method === "HEAD") {
						res.end();
						return;
					}
					res.end(slice);
					return;
				}
				res.statusCode = 200;
				res.setHeader("content-length", String(payloadBytes.length));
				if (req.method === "HEAD") {
					res.end();
					return;
				}
				res.end(payloadBytes);
				return;
			}

			if (url.pathname === "/multi-cookie") {
				res.statusCode = 200;
				res.setHeader("set-cookie", [
					"session=abc; Path=/; HttpOnly",
					"csrf=xyz; Path=/; SameSite=Lax",
				]);
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ ok: true }));
				return;
			}

			if (url.pathname === "/empty-204") {
				res.statusCode = 204;
				res.end();
				return;
			}

			if (url.pathname === "/not-modified-304") {
				res.statusCode = 304;
				res.setHeader("etag", '"v1"');
				res.end();
				return;
			}

			if (url.pathname.startsWith("/webdav")) {
				res.statusCode = req.method === "PROPFIND" ? 207 : 201;
				res.setHeader("content-type", "application/json");
				res.end(
					JSON.stringify({
						method: req.method,
						pathname: url.pathname,
						destination: req.headers.destination ?? null,
						depth: req.headers.depth ?? null,
						forwardedPrefix: req.headers["x-forwarded-prefix"] ?? null,
					}),
				);
				return;
			}

			res.statusCode = 404;
			res.end("Not Found");
		});

		await new Promise<void>((resolve) => {
			server.listen(0, "127.0.0.1", () => resolve());
		});
		const addr = server.address() as AddressInfo;
		upstreamBaseUrl = `http://127.0.0.1:${addr.port}`;
	});

	afterAll(async () => {
		await new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()));
		});
	});

	it("forwards query params, X-Forwarded-* headers, and forces accept-encoding: identity", async () => {
		const req = new Request(
			"http://localhost:3001/api/echo-headers?alpha=1&beta=two",
			{
				method: "GET",
				headers: {
					host: "drive.local:3001",
					cookie: "sid=test",
					connection: "keep-alive, x-strip-me",
					"x-strip-me": "hop-secret",
					"accept-encoding": "gzip, br",
				},
			},
		);

		const res = await forwardApiRequest(req, {
			env: { API_INTERNAL_URL: upstreamBaseUrl },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as {
			method: string;
			path: string;
			headers: Record<string, string | undefined>;
		};
		expect(body.path).toBe("/echo-headers?alpha=1&beta=two");
		expect(body.headers.cookie).toBe("sid=test");
		expect(body.headers["accept-encoding"]).toBe("identity");
		expect(body.headers["x-forwarded-proto"]).toBe("http");
		expect(body.headers["x-forwarded-host"]).toBe("drive.local:3001");
		expect(body.headers["x-strip-me"]).toBeUndefined();
	});

	it("streams >10MB (12MB) request body without truncation and preserves Content-Length", async () => {
		const size = 12 * 1024 * 1024;
		const payload = new Uint8Array(size);
		payload[0] = 0x41;
		payload[size - 1] = 0x5a;

		const prevInternal = process.env.API_INTERNAL_URL;
		process.env.API_INTERNAL_URL = upstreamBaseUrl;
		try {
			const req = new Request("http://localhost:3001/api/upload-large", {
				method: "POST",
				headers: {
					"content-type": "application/octet-stream",
					"content-length": String(size),
				},
				body: payload,
			});

			const res = await routePost(req);
			expect(res.status).toBe(200);
			const json = (await res.json()) as {
				receivedBytes: number;
				contentLengthHeader: string | null;
				firstByte: number | null;
				lastByte: number | null;
			};
			expect(json.receivedBytes).toBe(size);
			expect(json.contentLengthHeader).toBe(String(size));
			expect(json.firstByte).toBe(0x41);
			expect(json.lastByte).toBe(0x5a);
		} finally {
			if (prevInternal === undefined) {
				delete process.env.API_INTERNAL_URL;
			} else {
				process.env.API_INTERNAL_URL = prevInternal;
			}
		}
	});

	it("supports 206 Range downloads and HEAD / 204 / 304 null-body responses", async () => {
		const prevInternal = process.env.API_INTERNAL_URL;
		process.env.API_INTERNAL_URL = upstreamBaseUrl;
		try {
			const rangeRes = await routeGet(
				new Request("http://localhost:3001/api/range-file", {
					headers: { range: "bytes=2-5" },
				}),
			);
			expect(rangeRes.status).toBe(206);
			expect(rangeRes.headers.get("content-range")).toBe("bytes 2-5/16");
			expect(await rangeRes.text()).toBe("2345");

			const headRes = await forwardApiRequest(
				new Request("http://localhost:3001/api/range-file", {
					method: "HEAD",
				}),
				{ env: { API_INTERNAL_URL: upstreamBaseUrl } },
			);
			expect(headRes.status).toBe(200);
			expect(await headRes.text()).toBe("");

			const res204 = await routeGet(
				new Request("http://localhost:3001/api/empty-204"),
			);
			expect(res204.status).toBe(204);
			expect(res204.body).toBeNull();

			const res304 = await routeGet(
				new Request("http://localhost:3001/api/not-modified-304"),
			);
			expect(res304.status).toBe(304);
			expect(res304.headers.get("etag")).toBe('"v1"');
			expect(res304.body).toBeNull();
		} finally {
			if (prevInternal === undefined) {
				delete process.env.API_INTERNAL_URL;
			} else {
				process.env.API_INTERNAL_URL = prevInternal;
			}
		}
	});

	it("preserves multiple Set-Cookie headers", async () => {
		const res = await forwardApiRequest(
			new Request("http://localhost:3001/api/multi-cookie"),
			{ env: { API_INTERNAL_URL: upstreamBaseUrl } },
		);
		expect(res.status).toBe(200);
		expect(res.headers.getSetCookie()).toEqual([
			"session=abc; Path=/; HttpOnly",
			"csrf=xyz; Path=/; SameSite=Lax",
		]);
	});

	it.each(["/mcp", "/api/mcp"])(
		"%s 原样转发 MCP 协议与认证，禁用压缩与缓冲",
		async (path) => {
			const headers = {
				authorization: "Bearer test-token",
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				"mcp-protocol-version": "2025-06-18",
				"mcp-session-id": "client-session",
				"last-event-id": "42",
			};
			const body = JSON.stringify({ method: "initialize" });
			const previous = process.env.API_INTERNAL_URL;
			process.env.API_INTERNAL_URL = upstreamBaseUrl;
			try {
				const response = await protocolProxy(
					new Request(`http://localhost:3001${path}?v=1`, {
						method: "POST",
						headers: { ...headers, "accept-encoding": "gzip" },
						body,
					}) as never,
				);
				expect(response.headers.get("mcp-session-id")).toBe("server-session");
				expect(response.headers.get("x-accel-buffering")).toBe("no");
				expect(response.headers.get("cache-control")).toContain("no-transform");
				expect(await response.json()).toMatchObject({
					path: "/mcp?v=1",
					body,
					headers: { ...headers, "accept-encoding": "identity" },
				});
			} finally {
				if (previous === undefined) delete process.env.API_INTERNAL_URL;
				else process.env.API_INTERNAL_URL = previous;
			}
		},
	);

	it("forwards WebDAV methods via src/proxy.ts for both /webdav and /api/webdav", async () => {
		const prevInternal = process.env.API_INTERNAL_URL;
		process.env.API_INTERNAL_URL = upstreamBaseUrl;
		try {
			const directPropfindRes = await protocolProxy(
				new Request("http://localhost:3001/webdav/docs/", {
					method: "PROPFIND",
					headers: { depth: "1" },
				}) as never,
			);
			expect(directPropfindRes.status).toBe(207);
			expect(await directPropfindRes.json()).toEqual({
				method: "PROPFIND",
				pathname: "/webdav/docs/",
				destination: null,
				depth: "1",
				forwardedPrefix: null,
			});

			const propfindRes = await protocolProxy(
				new Request("http://localhost:3001/api/webdav/docs/", {
					method: "PROPFIND",
					headers: { depth: "1" },
				}) as never,
			);
			expect(propfindRes.status).toBe(207);
			expect(await propfindRes.json()).toEqual({
				method: "PROPFIND",
				pathname: "/webdav/docs/",
				destination: null,
				depth: "1",
				forwardedPrefix: "/api",
			});

			const copyRes = await protocolProxy(
				new Request("http://localhost:3001/api/webdav/a.txt", {
					method: "COPY",
					headers: {
						destination: "http://localhost:3001/api/webdav/b.txt",
					},
				}) as never,
			);
			expect(copyRes.status).toBe(201);
			expect(await copyRes.json()).toEqual({
				method: "COPY",
				pathname: "/webdav/a.txt",
				destination: "http://localhost:3001/webdav/b.txt",
				depth: null,
				forwardedPrefix: "/api",
			});
		} finally {
			if (prevInternal === undefined) {
				delete process.env.API_INTERNAL_URL;
			} else {
				process.env.API_INTERNAL_URL = prevInternal;
			}
		}
	});

	it("returns 502 Bad Gateway JSON when upstream is unreachable", async () => {
		const closedServer = createServer();
		await new Promise<void>((resolve) => {
			closedServer.listen(0, "127.0.0.1", () => resolve());
		});
		const closedPort = (closedServer.address() as AddressInfo).port;
		await new Promise<void>((resolve, reject) => {
			closedServer.close((err) => (err ? reject(err) : resolve()));
		});

		const res = await forwardApiRequest(
			new Request("http://localhost:3001/api/health"),
			{ env: { API_INTERNAL_URL: `http://127.0.0.1:${closedPort}` } },
		);
		expect(res.status).toBe(502);
		const body = (await res.json()) as { error: string; message: string };
		expect(body.error).toBe("BAD_GATEWAY");
	});
});
