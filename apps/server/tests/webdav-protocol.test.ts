import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { ApiUser } from "@cloudstorage/api/context";
import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import {
	createWebdavProtocolHandler,
	type WebdavRequestContext,
} from "@cloudstorage/api/webdav";
import {
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
	user,
	webdavCredentials,
} from "@cloudstorage/db";
import { hashPassword } from "@cloudstorage/storage";
import { Hono } from "hono";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import { createUserContext } from "../src/context";
import { streamNodeContent } from "../src/data-plane";
import type { Services } from "../src/services";
import { registerWebdav } from "../src/webdav";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const XML_HEAD =
	'<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
const SUPPORTED_LOCK_XML =
	"<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>";
const FIXED_UPDATED_AT = new Date("2026-12-01T08:30:00.000Z");
const HELLO_CONTENT = "Hello WebDAV 0123456789";
const UNICODE_NAME = "Café.txt";
const UNICODE_CONTENT = "café-content";

function resolveDatabaseUrl(): string {
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	const envPath = resolve(import.meta.dirname, "../../../.env");
	if (existsSync(envPath)) {
		const text = readFileSync(envPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^DATABASE_URL=(.*)$/);
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行 WebDAV 协议用例");
}

async function collectSubtreeIds(
	db: Database,
	rootIds: string[],
): Promise<string[]> {
	const result = new Set<string>(rootIds);
	let frontier = [...rootIds];
	while (frontier.length) {
		const rows = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(inArray(driveNodes.parentId, frontier));
		const next: string[] = [];
		for (const row of rows) {
			if (result.has(row.id)) continue;
			result.add(row.id);
			next.push(row.id);
		}
		frontier = next;
	}
	return [...result];
}

function extractFirstResponse(xml: string): string {
	const start = xml.indexOf("<D:response>");
	const end = xml.indexOf("</D:response>", start);
	if (start < 0 || end < 0) throw new Error("响应中没有 D:response");
	return xml.slice(start, end + "</D:response>".length);
}

describe("WebDAV 只读协议与接入层认证", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let deps: Services;
	let apiUser: ApiUser;
	let testUserId: string;
	let davUsername: string;
	let davPassword: string;
	let davCredentialId: string;
	let authHeader: string;
	let handler: ReturnType<typeof createWebdavProtocolHandler>;
	let app: Hono;
	let testRootName: string;
	let rootId: string;
	let docsId: string;
	let hello: { id: string; size: number };
	let unicodeFile: { id: string; size: number };

	const trackedNodeIds = new Set<string>();

	function buildServices(): Services {
		return {
			env: {
				DATABASE_URL: "",
				REDIS_URL: "",
				CORS_ORIGIN: "*",
				COOKIE_SECURE: "auto",
				BETTER_AUTH_SECRET: "test-secret-key-for-webdav-protocol",
				STORAGE_ENCRYPTION_KEY: "test-encryption-key-for-webdav-protocol",
				STORAGE_ROOT: storage.rootDir,
				NODE_ENV: "test",
				PORT: "3000",
				WEB_PORT: "3001",
				API_URL: "",
				API_INTERNAL_URL: "http://127.0.0.1:3000",
			},
			db,
			auth: {} as Services["auth"],
			storage,
			queue,
			mailer: {
				async send() {},
				async verify() {
					return { ok: true, message: "ok" };
				},
			} as unknown as Services["mailer"],
			redis: null,
			redisClient: null,
			queueConnection: null as unknown as Services["queueConnection"],
			async close() {},
		};
	}

	function buildRequestContext(): WebdavRequestContext {
		const context = createUserContext({
			deps,
			user: apiUser,
			headers: new Headers(),
			ip: "127.0.0.1",
			requestId: "protocol-test",
		});
		return { ...context, user: apiUser };
	}

	function request(
		path: string,
		init: RequestInit & { method: string },
	): Promise<Response> {
		return handler(
			new Request(`http://localhost${path}`, init),
			buildRequestContext(),
		);
	}

	function propfind(
		path: string,
		headers: Record<string, string> = {},
		body?: string,
	): Promise<Response> {
		return request(path, {
			method: "PROPFIND",
			headers,
			...(body === undefined ? {} : { body }),
		});
	}

	function rootPath(suffix = ""): string {
		return `/webdav/${testRootName}${suffix}`;
	}

	type InsertNodeInput = {
		parentId: string | null;
		name: string;
		type: "file" | "folder";
		size?: number;
		mimeType?: string | null;
		checksum?: string | null;
	};

	async function insertNode(input: InsertNodeInput): Promise<string> {
		const id = `node_proto_${randomUUID().replace(/-/g, "")}`;
		await db.insert(driveNodes).values({
			id,
			parentId: input.parentId,
			parentKey: input.parentId ?? "root",
			name: input.name,
			nameNormalized: normalizeNameKey(input.name),
			type: input.type,
			size: input.size ?? 0,
			mimeType: input.mimeType ?? null,
			checksum: input.checksum ?? null,
			createdAt: FIXED_UPDATED_AT,
			updatedAt: FIXED_UPDATED_AT,
		});
		trackedNodeIds.add(id);
		return id;
	}

	async function insertFile(
		parentId: string | null,
		name: string,
		content: string | Buffer,
		options: {
			nodeChecksum?: string | null;
			placementChecksum?: string | null;
			mimeType?: string | null;
			withPlacement?: boolean;
		} = {},
	): Promise<{ id: string; size: number }> {
		const data = Buffer.isBuffer(content)
			? content
			: Buffer.from(content, "utf8");
		const id = await insertNode({
			parentId,
			name,
			type: "file",
			size: data.length,
			mimeType: options.mimeType ?? "text/plain",
			checksum: options.nodeChecksum ?? null,
		});
		if (options.withPlacement !== false) {
			const objectKey = `objects/${randomUUID()}`;
			await storage.adapterFor(defaultConnection).putObject(objectKey, data, {
				contentType: options.mimeType ?? "text/plain",
			});
			await db.insert(objectPlacements).values({
				id: `placement_${randomUUID().replace(/-/g, "")}`,
				nodeId: id,
				connectionId: defaultConnection.id,
				objectKey,
				size: data.length,
				checksum: options.placementChecksum ?? null,
				status: "active",
			});
		}
		return { id, size: data.length };
	}

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const existing = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existing[0]) {
			defaultConnection = existing[0];
		} else {
			const id = `conn_proto_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "协议测试默认连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!inserted[0]) throw new Error("无法创建默认存储连接");
			defaultConnection = inserted[0];
			createdDefaultConnection = true;
		}

		const suffix = randomUUID().slice(0, 8);
		testUserId = `user_proto_${suffix}`;
		davUsername = `dav_proto_${suffix}`;
		davPassword = `pass_${randomUUID().replace(/-/g, "")}`;
		davCredentialId = `davcred_proto_${suffix}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "WebDAV 协议测试用户",
			email: `proto-test-${suffix}@example.local`,
			emailVerified: true,
			username: davUsername,
			displayUsername: davUsername,
			role: "admin",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(webdavCredentials).values({
			id: davCredentialId,
			userId: testUserId,
			name: "Protocol Test",
			username: davUsername,
			passwordHash: await hashPassword(davPassword),
			createdAt: now,
		});
		authHeader = `Basic ${Buffer.from(`${davUsername}:${davPassword}`, "utf8").toString("base64")}`;
		apiUser = {
			id: testUserId,
			name: "WebDAV 协议测试用户",
			email: `proto-test-${suffix}@example.local`,
			emailVerified: true,
			username: davUsername,
			displayUsername: davUsername,
			role: "admin",
			mustChangePassword: false,
			disabled: false,
			createdAt: now.toISOString(),
			updatedAt: now.toISOString(),
		};
	});

	beforeEach(async () => {
		trackedNodeIds.clear();
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		deps = buildServices();
		handler = createWebdavProtocolHandler({
			createFileSpace: () => {
				throw new Error("只读协议测试不应创建文件空间");
			},
			audit: async () => {
				throw new Error("只读协议测试不应写审计");
			},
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
		app = new Hono();
		registerWebdav(app, deps);
		testRootName = `proto-${randomUUID().slice(0, 8)}`;
		rootId = await insertNode({
			parentId: null,
			name: testRootName,
			type: "folder",
		});
		docsId = await insertNode({
			parentId: rootId,
			name: "docs",
			type: "folder",
		});
		await insertFile(docsId, "nested.txt", "nested-content", {
			nodeChecksum: "node-sum-nested",
		});
		hello = await insertFile(rootId, "hello.txt", HELLO_CONTENT, {
			nodeChecksum: "node-sum-hello",
			placementChecksum: "placement-sum-hello",
		});
		unicodeFile = await insertFile(rootId, UNICODE_NAME, UNICODE_CONTENT, {
			nodeChecksum: "node-sum-cafe",
		});
	});

	afterEach(async () => {
		const roots = [...trackedNodeIds];
		if (roots.length > 0) {
			const allIds = await collectSubtreeIds(db, roots);
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, allIds));
			await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		}
		trackedNodeIds.clear();
		storage.clear();
		queue.clear();
	});

	afterAll(async () => {
		await db
			.delete(webdavCredentials)
			.where(eq(webdavCredentials.id, davCredentialId));
		await db.delete(user).where(eq(user.id, testUserId));
		if (createdDefaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	it("OPTIONS 返回 Class 2 能力声明且空体", async () => {
		const res = await request("/webdav/", { method: "OPTIONS" });
		expect(res.status).toBe(200);
		expect(res.headers.get("dav")).toBe("1, 2");
		expect(res.headers.get("allow")).toBe(
			"OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE, COPY, MOVE, LOCK, UNLOCK",
		);
		expect(res.headers.get("ms-author-via")).toBe("DAV");
		expect(res.headers.get("content-type")).toBeNull();
		expect(await res.text()).toBe("");
	});

	it("PROPFIND 根地址返回固定属性集合并以 /webdav/ 结尾的 href", async () => {
		const res = await propfind("/webdav/", { Depth: "0" });
		expect(res.status).toBe(207);
		expect(res.headers.get("content-type")).toBe(
			"application/xml; charset=utf-8",
		);
		expect(res.headers.get("x-robots-tag")).toBe("noindex");
		const xml = await res.text();
		expect(xml.startsWith(XML_HEAD)).toBe(true);
		expect(xml.endsWith("</D:multistatus>")).toBe(true);
		const row = extractFirstResponse(xml);
		expect(
			row.startsWith(
				"<D:response><D:href>/webdav/</D:href><D:propstat><D:prop><D:displayname>云端文件</D:displayname><D:resourcetype><D:collection/></D:resourcetype><D:getcontentlength>0</D:getcontentlength><D:getcontenttype>httpd/unix-directory</D:getcontenttype><D:getlastmodified>",
			),
		).toBe(true);
		expect(row).toContain(
			`</D:getlastmodified><D:getetag>&quot;root&quot;</D:getetag>${SUPPORTED_LOCK_XML}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
		);
		expect(xml).not.toContain("D:owner");
		expect(xml).not.toContain("D:lockdiscovery");
		expect((xml.match(/<D:response>/g) ?? []).length).toBe(1);
	});

	it("PROPFIND 目录返回固定字段、集合尾斜杠与真实子项名称", async () => {
		const res = await propfind(rootPath("/"), { Depth: "1" });
		expect(res.status).toBe(207);
		const xml = await res.text();

		expect(xml).toContain(
			`<D:response><D:href>/webdav/${testRootName}/hello.txt</D:href><D:propstat><D:prop><D:displayname>hello.txt</D:displayname><D:resourcetype></D:resourcetype><D:getcontentlength>${hello.size}</D:getcontentlength><D:getcontenttype>text/plain</D:getcontenttype><D:getlastmodified>${FIXED_UPDATED_AT.toUTCString()}</D:getlastmodified><D:getetag>&quot;node-sum-hello&quot;</D:getetag>${SUPPORTED_LOCK_XML}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
		);
		expect(xml).toContain(
			`<D:response><D:href>/webdav/${testRootName}/docs/</D:href><D:propstat><D:prop><D:displayname>docs</D:displayname><D:resourcetype><D:collection/></D:resourcetype><D:getcontentlength>0</D:getcontentlength><D:getcontenttype>httpd/unix-directory</D:getcontenttype><D:getlastmodified>${FIXED_UPDATED_AT.toUTCString()}</D:getlastmodified><D:getetag>&quot;${docsId}-0&quot;</D:getetag>${SUPPORTED_LOCK_XML}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
		);
		expect(xml).toContain(
			`<D:href>/webdav/${testRootName}/Caf%C3%A9.txt</D:href>`,
		);
		expect(xml).toContain("<D:displayname>Café.txt</D:displayname>");
		expect(xml).not.toContain("nested.txt");
		expect((xml.match(/<D:response>/g) ?? []).length).toBe(4);
		expect(xml).toContain(
			`<D:response><D:href>/webdav/${testRootName}/</D:href>`,
		);
		expect(xml).toContain(`<D:displayname>${testRootName}</D:displayname>`);
		expect(xml).toContain(`<D:getetag>&quot;${rootId}-0&quot;</D:getetag>`);

		// 请求地址不带尾斜杠时，集合 href 仍补尾斜杠
		const selfNoSlash = await propfind(rootPath(""), { Depth: "0" });
		expect(selfNoSlash.status).toBe(207);
		const selfXml = await selfNoSlash.text();
		expect(selfXml).toContain(`<D:href>/webdav/${testRootName}/</D:href>`);
	});

	it("PROPFIND Depth 只区分 0 与非 0，且非 0 仅列一层", async () => {
		const selfOnly = await propfind(rootPath("/"), { Depth: "0" });
		const selfXml = await selfOnly.text();
		expect((selfXml.match(/<D:response>/g) ?? []).length).toBe(1);
		expect(selfXml).toContain(`<D:href>/webdav/${testRootName}/</D:href>`);
		expect(selfXml).not.toContain("hello.txt");

		for (const depth of ["1", "infinity", "0,", undefined]) {
			const headers: Record<string, string> =
				depth === undefined ? {} : { Depth: depth };
			const res = await propfind(rootPath("/"), headers);
			expect(res.status).toBe(207);
			const xml = await res.text();
			expect((xml.match(/<D:response>/g) ?? []).length).toBe(4);
			expect(xml).toContain("/hello.txt</D:href>");
			expect(xml).toContain("/docs/</D:href>");
			expect(xml).not.toContain("nested.txt");
		}
	});

	it("PROPFIND 忽略请求体（坏 XML 不报错、属性集不裁剪）", async () => {
		const res = await request(rootPath("/"), {
			method: "PROPFIND",
			headers: { Depth: "0", "Content-Type": "application/xml" },
			body: '<D:propfind xmlns:D="DAV:"><D:prop><D:getcontentlength/></D:prop></D:propfind',
		});
		expect(res.status).toBe(207);
		const xml = await res.text();
		expect(xml).toContain("<D:displayname>");
		expect(xml).toContain("<D:supportedlock>");
	});

	it("PROPFIND 尊重 X-Forwarded-Prefix，非法前缀回退为无前缀", async () => {
		const rootRes = await propfind("/webdav/", {
			Depth: "0",
			"X-Forwarded-Prefix": "/api",
		});
		expect(await rootRes.text()).toContain("<D:href>/api/webdav/</D:href>");

		const dir = await propfind(rootPath("/"), {
			Depth: "1",
			"X-Forwarded-Prefix": "/api",
		});
		const dirXml = await dir.text();
		expect(dirXml).toContain(`<D:href>/api/webdav/${testRootName}/</D:href>`);
		expect(dirXml).toContain(
			`<D:href>/api/webdav/${testRootName}/hello.txt</D:href>`,
		);
		expect(dirXml).toContain(
			`<D:href>/api/webdav/${testRootName}/docs/</D:href>`,
		);

		const invalid = await propfind(rootPath("/"), {
			Depth: "0",
			"X-Forwarded-Prefix": "https://evil.example/api",
		});
		const invalidXml = await invalid.text();
		expect(invalidXml).toContain(`<D:href>/webdav/${testRootName}/</D:href>`);
		expect(invalidXml).not.toContain("evil.example");
	});

	it("PROPFIND 不存在的路径返回 404 资源不存在", async () => {
		const res = await propfind(rootPath("/missing"));
		expect(res.status).toBe(404);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=UTF-8");
		expect(await res.text()).toBe("资源不存在");
	});

	it("非法百分号编码与 NUL 段返回 400 路径不合法", async () => {
		const badEncoded = await propfind("/webdav/%E0%A4%A");
		expect(badEncoded.status).toBe(400);
		expect(await badEncoded.text()).toBe("路径不合法");

		const nul = await propfind(`${rootPath("/")}%00evil`);
		expect(nul.status).toBe(400);
		expect(await nul.text()).toBe("路径不合法");
	});

	it("GET 返回完整内容与下载头（ETag 取 objectPlacement 校验和）", async () => {
		const res = await request(rootPath("/hello.txt"), { method: "GET" });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(HELLO_CONTENT);
		expect(res.headers.get("etag")).toBe('"placement-sum-hello"');
		expect(res.headers.get("content-type")).toBe("text/plain");
		expect(res.headers.get("content-length")).toBe(String(hello.size));
		expect(res.headers.get("accept-ranges")).toBe("bytes");
		expect(res.headers.get("content-disposition")).toBe(
			"inline; filename*=UTF-8''hello.txt",
		);
		expect(res.headers.get("cache-control")).toBe(
			"private, max-age=0, must-revalidate",
		);
		expect(res.headers.get("x-robots-tag")).toBe("noindex");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(res.headers.get("content-security-policy")).toBe(
			"default-src 'none'; frame-ancestors 'self'",
		);
	});

	it("GET Range 命中返回 206 与 Content-Range，非法 Range 返回 416", async () => {
		const size = hello.size;
		const partial = await request(rootPath("/hello.txt"), {
			method: "GET",
			headers: { Range: "bytes=2-5" },
		});
		expect(partial.status).toBe(206);
		expect(await partial.text()).toBe(HELLO_CONTENT.slice(2, 6));
		expect(partial.headers.get("content-range")).toBe(`bytes 2-5/${size}`);
		expect(partial.headers.get("content-length")).toBe("4");
		expect(partial.headers.get("etag")).toBe('"placement-sum-hello"');
		expect(partial.headers.get("accept-ranges")).toBe("bytes");

		const suffix = await request(rootPath("/hello.txt"), {
			method: "GET",
			headers: { Range: "bytes=-4" },
		});
		expect(suffix.status).toBe(206);
		expect(await suffix.text()).toBe(HELLO_CONTENT.slice(-4));
		expect(suffix.headers.get("content-range")).toBe(
			`bytes ${size - 4}-${size - 1}/${size}`,
		);

		const openEnded = await request(rootPath("/hello.txt"), {
			method: "GET",
			headers: { Range: "bytes=20-" },
		});
		expect(openEnded.status).toBe(206);
		expect(await openEnded.text()).toBe(HELLO_CONTENT.slice(20));
		expect(openEnded.headers.get("content-range")).toBe(
			`bytes 20-${size - 1}/${size}`,
		);

		for (const range of [
			"bytes=999-1000",
			"bytes=5-2",
			"bytes=0-1,3-4",
			"items=0-1",
		]) {
			const res = await request(rootPath("/hello.txt"), {
				method: "GET",
				headers: { Range: range },
			});
			expect(res.status).toBe(416);
			expect(res.headers.get("content-range")).toBe(`bytes */${size}`);
			expect(await res.text()).toBe("");
		}
	});

	it("GET/HEAD 的 If-None-Match 精确命中返回 304 且优先于 Range", async () => {
		const etag = '"placement-sum-hello"';
		const res = await request(rootPath("/hello.txt"), {
			method: "GET",
			headers: { "If-None-Match": etag },
		});
		expect(res.status).toBe(304);
		expect(await res.text()).toBe("");
		expect(res.headers.get("etag")).toBe(etag);
		expect(res.headers.get("content-length")).toBeNull();
		expect(res.headers.get("accept-ranges")).toBe("bytes");

		const mismatch = await request(rootPath("/hello.txt"), {
			method: "GET",
			headers: { "If-None-Match": '"other"' },
		});
		expect(mismatch.status).toBe(200);
		expect(await mismatch.text()).toBe(HELLO_CONTENT);

		const rangeWithMatch = await request(rootPath("/hello.txt"), {
			method: "GET",
			headers: { "If-None-Match": etag, Range: "bytes=0-1" },
		});
		expect(rangeWithMatch.status).toBe(304);
		expect(await rangeWithMatch.text()).toBe("");

		const head = await request(rootPath("/hello.txt"), {
			method: "HEAD",
			headers: { "If-None-Match": etag },
		});
		expect(head.status).toBe(304);
		expect(await head.text()).toBe("");
		expect(head.headers.get("etag")).toBe(etag);
	});

	it("HEAD 保留与 GET 相同的响应头且没有响应体", async () => {
		const get = await request(rootPath("/hello.txt"), { method: "GET" });
		const head = await request(rootPath("/hello.txt"), { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(await head.text()).toBe("");
		for (const name of [
			"content-type",
			"content-length",
			"etag",
			"accept-ranges",
			"content-disposition",
			"cache-control",
			"x-robots-tag",
			"x-content-type-options",
			"content-security-policy",
		]) {
			expect(head.headers.get(name)).toBe(get.headers.get(name));
		}

		const rangeHead = await request(rootPath("/hello.txt"), {
			method: "HEAD",
			headers: { Range: "bytes=2-5" },
		});
		expect(rangeHead.status).toBe(206);
		expect(await rangeHead.text()).toBe("");
		expect(rangeHead.headers.get("content-range")).toBe(
			`bytes 2-5/${hello.size}`,
		);
		expect(rangeHead.headers.get("content-length")).toBe("4");
	});

	it("GET/HEAD 缺失 404、根与文件夹 405，读取异常吞成 404", async () => {
		const missing = await request(rootPath("/missing.txt"), {
			method: "GET",
		});
		expect(missing.status).toBe(404);
		expect(missing.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);
		expect(await missing.text()).toBe("资源不存在");

		const headMissing = await request(rootPath("/missing.txt"), {
			method: "HEAD",
		});
		expect(headMissing.status).toBe(404);
		expect(await headMissing.text()).toBe("");
		expect(headMissing.headers.get("content-type")).toBe(
			"text/plain; charset=UTF-8",
		);

		const root = await request("/webdav/", { method: "GET" });
		expect(root.status).toBe(405);
		expect(await root.text()).toBe(
			"这是 WebDAV 挂载地址。浏览器无法浏览 WebDAV 目录，请使用 Finder、资源管理器或第三方客户端连接。",
		);
		const rootHead = await request("/webdav/", { method: "HEAD" });
		expect(rootHead.status).toBe(405);
		expect(await rootHead.text()).toBe("");

		for (const suffix of ["/docs", "/docs/"]) {
			const folder = await request(rootPath(suffix), { method: "GET" });
			expect(folder.status).toBe(405);
			expect(await folder.text()).toBe("不能直接读取文件夹");
			const folderHead = await request(rootPath(suffix), {
				method: "HEAD",
			});
			expect(folderHead.status).toBe(405);
			expect(await folderHead.text()).toBe("");
		}

		// 节点存在但没有对象放置：读取异常吞成 404「文件内容不存在」
		await insertNode({
			parentId: rootId,
			name: "orphan.txt",
			type: "file",
			size: 5,
			mimeType: "text/plain",
			checksum: "sum-orphan",
		});
		const orphan = await request(rootPath("/orphan.txt"), { method: "GET" });
		expect(orphan.status).toBe(404);
		expect(await orphan.text()).toBe("文件内容不存在");
		const orphanHead = await request(rootPath("/orphan.txt"), {
			method: "HEAD",
		});
		expect(orphanHead.status).toBe(404);
		expect(await orphanHead.text()).toBe("");
	});

	it("路径大小写与 Unicode 等价写法定位同一节点（复用共享按名查询）", async () => {
		const upper = await request(rootPath("/HELLO.TXT"), { method: "GET" });
		expect(upper.status).toBe(200);
		expect(await upper.text()).toBe(HELLO_CONTENT);

		// 库中为 NFC，请求用 NFD 写法
		const nfd = await request(rootPath("/Cafe%CC%81.txt"), {
			method: "GET",
		});
		expect(nfd.status).toBe(200);
		expect(await nfd.text()).toBe(UNICODE_CONTENT);
		expect(nfd.headers.get("content-length")).toBe(String(unicodeFile.size));
		expect(nfd.headers.get("content-disposition")).toBe(
			"inline; filename*=UTF-8''Caf%C3%A9.txt",
		);

		const nested = await request(rootPath("/DOCS/NESTED.TXT"), {
			method: "GET",
		});
		expect(nested.status).toBe(200);
		expect(await nested.text()).toBe("nested-content");

		const folder = await propfind(rootPath("/Docs"), { Depth: "0" });
		expect(folder.status).toBe(207);
		expect(await folder.text()).toContain(
			"<D:displayname>docs</D:displayname>",
		);
	});

	// 认证挑战路径：通过 Hono 接入层验证，凭据校验与 lastUsedAt 仍留在服务层。
	it("接入层：未提供凭据时 OPTIONS 也返回 401 与 WWW-Authenticate challenge", async () => {
		const res = await app.request("/webdav/", { method: "OPTIONS" });
		expect(res.status).toBe(401);
		expect(res.headers.get("www-authenticate")).toBe(
			'Basic realm="CloudStorage WebDAV", charset="UTF-8"',
		);
		expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		expect(await res.text()).toBe("需要 WebDAV 认证");
	});

	it("接入层：错误凭据与非法 Basic 头返回 401 challenge", async () => {
		const wrongPassword = `Basic ${Buffer.from(
			`${davUsername}:wrong-password`,
			"utf8",
		).toString("base64")}`;
		const wrongRes = await app.request("/webdav/", {
			method: "OPTIONS",
			headers: { Authorization: wrongPassword },
		});
		expect(wrongRes.status).toBe(401);
		expect(wrongRes.headers.get("www-authenticate")).toBe(
			'Basic realm="CloudStorage WebDAV", charset="UTF-8"',
		);
		expect(await wrongRes.text()).toBe("需要 WebDAV 认证");

		const malformed = await app.request("/webdav/", {
			method: "OPTIONS",
			headers: { Authorization: "Bearer not-basic" },
		});
		expect(malformed.status).toBe(401);
		expect(malformed.headers.get("www-authenticate")).toContain("Basic realm=");
	});

	it("接入层：合法凭据可通过 OPTIONS 能力探测并更新 lastUsedAt", async () => {
		await db
			.update(webdavCredentials)
			.set({ lastUsedAt: null })
			.where(eq(webdavCredentials.id, davCredentialId));
		const before = Date.now();
		const res = await app.request("/webdav/", {
			method: "OPTIONS",
			headers: { Authorization: authHeader },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("dav")).toBe("1, 2");
		expect(res.headers.get("allow")).toBe(
			"OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE, COPY, MOVE, LOCK, UNLOCK",
		);
		expect(res.headers.get("ms-author-via")).toBe("DAV");
		expect(await res.text()).toBe("");

		const [row] = await db
			.select()
			.from(webdavCredentials)
			.where(eq(webdavCredentials.id, davCredentialId));
		expect(row?.lastUsedAt).toBeInstanceOf(Date);
		expect(row?.lastUsedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
	});

	it("接入层：只读方法经协议模块转发（PROPFIND 207、GET/HEAD 200）", async () => {
		const propfindRes = await app.request(`/webdav/${testRootName}/`, {
			method: "PROPFIND",
			headers: { Authorization: authHeader, Depth: "1" },
		});
		expect(propfindRes.status).toBe(207);
		expect(await propfindRes.text()).toContain(
			`<D:href>/webdav/${testRootName}/hello.txt</D:href>`,
		);

		const getRes = await app.request(`/webdav/${testRootName}/hello.txt`, {
			method: "GET",
			headers: { Authorization: authHeader },
		});
		expect(getRes.status).toBe(200);
		expect(await getRes.text()).toBe(HELLO_CONTENT);

		const headRes = await app.request(`/webdav/${testRootName}/hello.txt`, {
			method: "HEAD",
			headers: { Authorization: authHeader },
		});
		expect(headRes.status).toBe(200);
		expect(await headRes.text()).toBe("");
		expect(headRes.headers.get("etag")).toBe('"placement-sum-hello"');
	});
});
