import { once } from "node:events";
import { resolve } from "node:path";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { handleMcpRequest, type McpToolRegistrar } from "@cloudstorage/api/mcp";
import { createAuth, hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	auditLogs,
	createDb,
	driveNodes,
	eq,
	inArray,
	mcpCredentials,
	user,
} from "@cloudstorage/db";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { resolveEnv } from "../../../scripts/lib/env";
import { createApp } from "../src/app";
import type { Services } from "../src/services";
import { systemContext } from "../src/system-context";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
} from "./helpers/memory-ports";

const env = {
	DATABASE_URL:
		resolveEnv(resolve(import.meta.dirname, "../../..")).DATABASE_URL ?? "",
	NODE_ENV: "test",
	CORS_ORIGIN: "https://client.example",
	COOKIE_SECURE: "auto",
	BETTER_AUTH_SECRET: "mcp-test-auth-secret-example-0123456789abcdef",
	STORAGE_ENCRYPTION_KEY: "mcp-test-storage-key-0123456789abcdef",
} as Services["env"];
const db = createDb(env);
let now = new Date("2030-01-01T00:00:00.000Z");
const deps: Services = {
	now: () => now,
	db,
	env,
	auth: createAuth(env, db),
	storage: createMemoryStorageService(),
	queue: createMemoryQueuePort(),
	redis: null,
	redisClient: null,
	queueConnection: null as unknown as Services["queueConnection"],
	mailer: {} as Services["mailer"],
	async close() {},
};
const owner = `mcp_${crypto.randomUUID().slice(0, 8)}`;
const other = `${owner}_b`;
const space = createFileSpace(deps);
async function folder(
	name: string = crypto.randomUUID(),
	parentId: string | null = null,
) {
	return space.createFolder({ name, parentId, actorId: owner });
}
let app = createApp(deps);
let server: ReturnType<typeof serve>;
let base: string;
let cookie: string;
let otherCookie: string;

async function rpc(
	path: string,
	input?: unknown,
	session = cookie,
	status = 200,
) {
	const response = await fetch(`${base}/rpc/${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", cookie: session },
		body: JSON.stringify({ json: input }),
	});
	expect(response.status, path).toBe(status);
	return ((await response.json()) as { json: unknown }).json;
}

beforeAll(async () => {
	const password = "McpTest!12345";
	const hash = await hashAuthPassword(password);
	const ids = [owner, other];
	await db.insert(user).values(
		ids.map((id) => ({
			id,
			name: id,
			username: id,
			email: `${id}@example.test`,
			emailVerified: true,
		})),
	);
	await db.insert(account).values(
		ids.map((id) => ({
			id,
			providerId: "credential",
			accountId: id,
			userId: id,
			password: hash,
		})),
	);
	server = serve({
		fetch: (req) =>
			new URL(req.url).pathname === "/sandbox"
				? handleMcpRequest(req, { ...systemContext(deps), now: () => now }, [
						registerLookup,
					])
				: app.fetch(req),
		hostname: "127.0.0.1",
		port: 0,
	});
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("无法启动 MCP 测试服务");
	base = `http://127.0.0.1:${address.port}`;
	async function login(identifier: string) {
		const response = await fetch(`${base}/rpc/auth/login`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ json: { identifier, password } }),
		});
		expect(response.status).toBe(200);
		return response.headers
			.getSetCookie()
			.map((item) => item.split(";")[0])
			.join("; ");
	}
	cookie = await login(owner);
	otherCookie = await login(other);
});
afterEach(async () => {
	now = new Date("2030-01-01T00:00:00.000Z");
	await db.update(user).set({ disabled: false }).where(eq(user.id, owner));
	await db.delete(mcpCredentials).where(eq(mcpCredentials.userId, owner));
	await db.delete(driveNodes).where(eq(driveNodes.createdById, owner));
});
afterAll(async () => {
	server?.close();
	await db.delete(auditLogs).where(inArray(auditLogs.actorId, [owner, other]));
	await db.delete(user).where(inArray(user.id, [owner, other]));
	await db.$client.end();
});

async function issue(input: Record<string, unknown> = {}) {
	return (await rpc("mcp/createCredential", {
		name: "桌面助手",
		permission: "read",
		...input,
	})) as { credential: { id: string; tokenPrefix: string }; token: string };
}

it("MCP 预检允许认证、内容协商和协议头，仅受信来源可跨源读取响应头", async () => {
	const origin = env.CORS_ORIGIN;
	const headers = [
		"authorization",
		"content-type",
		"accept",
		"mcp-protocol-version",
		"mcp-session-id",
		"last-event-id",
	];
	const response = await fetch(`${base}/mcp`, {
		method: "OPTIONS",
		headers: {
			origin,
			"Access-Control-Request-Method": "POST",
			"Access-Control-Request-Headers": headers.join(","),
		},
	});
	expect(response.status).toBe(204);
	expect(response.headers.get("access-control-allow-origin")).toBe(origin);
	expect(response.headers.get("access-control-allow-methods")).toContain(
		"POST",
	);
	expect(
		response.headers
			.get("access-control-allow-headers")
			?.toLowerCase()
			.split(/,\s*/),
	).toEqual(expect.arrayContaining(headers));
	const denied = await fetch(`${base}/mcp`, {
		method: "POST",
		headers: { origin },
	});
	expect(denied.status).toBe(401);
	expect(
		denied.headers
			.get("access-control-expose-headers")
			?.toLowerCase()
			.split(/,\s*/),
	).toEqual(
		expect.arrayContaining([
			"mcp-session-id",
			"mcp-protocol-version",
			"www-authenticate",
		]),
	);
	const untrusted = await fetch(`${base}/mcp`, {
		method: "POST",
		headers: { origin: "https://untrusted.example" },
	});
	expect(untrusted.headers.has("access-control-allow-origin")).toBe(false);
	expect(untrusted.status).toBe(403);
});

const registerLookup: McpToolRegistrar = (
	server,
	{ sandbox, context, credential },
) => {
	server.registerTool(
		"lookup",
		{ inputSchema: { path: z.string().optional(), id: z.string().optional() } },
		async ({ path, id }) => {
			const target =
				id === undefined
					? await sandbox.resolvePath(path ?? "")
					: await sandbox.resolveId(id);
			return {
				content: [],
				structuredContent: {
					id: target.node?.id ?? null,
					path: target.path,
					issuer: context.user.id,
					permission: credential.permission,
				},
			};
		},
	);
};

it("工具只解析沙箱内的相对路径与标识，拒绝穿越、已移出和回收站节点", async () => {
	const root = await folder();
	const outside = await folder();
	const docs = await folder("Docs", root.id);
	const child = await folder("资料", docs.id);
	const { token } = await issue({
		rootNodeId: root.id,
		permission: "readWrite",
	});
	const client = await connect(token, "/sandbox");
	const lookup = (args: { id?: string; path?: string }) =>
		client.callTool({ name: "lookup", arguments: args });
	try {
		expect(await lookup({ path: "" })).toMatchObject({
			structuredContent: {
				id: root.id,
				path: "",
				issuer: owner,
				permission: "readWrite",
			},
		});
		for (const args of [{ id: child.id }, { path: "docs/资料" }]) {
			expect(await lookup(args)).toMatchObject({
				structuredContent: { id: child.id, path: "Docs/资料" },
			});
		}
		for (const args of [
			{ path: `../${outside.name}` },
			{ path: "Docs/../Docs" },
			{ path: "/Docs" },
			{ path: "..\\Docs" },
			{ id: outside.id },
			{ path: outside.name },
		]) {
			expect(await lookup(args)).toMatchObject({ isError: true });
		}
		await space.move({ nodeIds: [child.id], targetParentId: outside.id });
		expect(await lookup({ id: child.id })).toMatchObject({ isError: true });
		await space.moveToTrash({ nodeIds: [docs.id] });
		for (const args of [{ id: docs.id }, { path: "Docs" }])
			expect(await lookup(args)).toMatchObject({ isError: true });
	} finally {
		await client.close();
	}
	const globalClient = await connect((await issue()).token, "/sandbox");
	try {
		expect(
			await globalClient.callTool({
				name: "lookup",
				arguments: { id: child.id },
			}),
		).toMatchObject({ structuredContent: { path: `${outside.name}/资料` } });
	} finally {
		await globalClient.close();
	}
});

it("只认原文件夹，回收站暂停、恢复后续用，清除后同名重建也不能重新授权", async () => {
	const root = await folder();
	const { credential, token } = await issue({ rootNodeId: root.id });
	const client = await connect(token);
	try {
		const nodeIds = [root.id];
		await space.moveToTrash({ nodeIds });
		await expect(client.ping()).rejects.toMatchObject({ code: 403 });
		expect(await rpc("mcp/listCredentials")).toMatchObject({
			items: [{ status: "trashed", rootNodeId: root.id }],
		});
		await space.restoreFromTrash({ nodeIds });
		await client.ping();
		await db
			.update(driveNodes)
			.set({ type: "file" })
			.where(eq(driveNodes.id, root.id));
		await expect(client.ping()).rejects.toMatchObject({ code: 403 });
		await db
			.update(driveNodes)
			.set({ type: "folder" })
			.where(eq(driveNodes.id, root.id));
		await space.moveToTrash({ nodeIds });
		await space.purge({ nodeIds });
		await folder(root.name);
		await expect(client.ping()).rejects.toMatchObject({ code: 403 });
		expect(await rpc("mcp/listCredentials")).toMatchObject({
			items: [
				{
					id: credential.id,
					status: "invalid",
					scopedToRoot: true,
					rootNodeId: null,
					rootNodeName: root.name,
				},
			],
		});
	} finally {
		await client.close();
	}
});

it("登录态、WebDAV 和分享令牌都不能代替 Bearer 凭据，逐次检查禁用和到期边界", async () => {
	const root = await folder();
	const dav = (await rpc("webdav/createCredential", { name: "DAV" })) as {
		password: string;
		credential: { username: string };
	};
	const share = (await rpc("shares/create", {
		nodeId: root.id,
		expiresIn: "7d",
	})) as { token: string };
	expect(share.token).toBeTruthy();
	const basic = Buffer.from(
		`${dav.credential.username}:${dav.password}`,
	).toString("base64");
	for (const authorization of [
		"",
		`Basic ${basic}`,
		`Bearer ${dav.password}`,
		`Bearer ${share.token}`,
		"Bearer invalid",
	]) {
		const response = await fetch(`${base}/mcp`, {
			method: "POST",
			headers: { cookie, authorization },
		});
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe("Bearer");
	}
	const expiresAt = "2030-01-02T00:00:00.000Z";
	const { token } = await issue({ expiresAt });
	const client = await connect(token);
	try {
		await client.ping();
		const lastUsedAt = now.toISOString();
		await db.update(user).set({ disabled: true }).where(eq(user.id, owner));
		now = new Date("2030-01-01T23:59:59.999Z");
		await expect(client.ping()).rejects.toMatchObject({ code: 403 });
		await db.update(user).set({ disabled: false }).where(eq(user.id, owner));
		now = new Date(expiresAt);
		await expect(client.ping()).rejects.toMatchObject({ code: 401 });
		expect(await rpc("mcp/listCredentials")).toMatchObject({
			items: [{ lastUsedAt, status: "expired" }],
		});
	} finally {
		await client.close();
	}
});

async function connect(token: string, path = "/mcp") {
	const client = new Client({ name: "cloudstorage-test", version: "1.0" });
	const transport = new StreamableHTTPClientTransport(new URL(base + path), {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	});
	await client.connect(transport);
	expect(transport.sessionId).toBeUndefined();
	return client;
}

it("官方客户端无状态握手，替换应用后同一客户端可继续请求，撤销后下一次请求立即拒绝", async () => {
	const { token, credential } = await issue();
	const client = await connect(token);
	try {
		expect(client.getServerCapabilities()?.tools).toBeDefined();
		app = createApp(deps);
		now = new Date("2030-01-02T00:00:00.000Z");
		await client.ping();
		expect(await client.listTools()).toMatchObject({
			tools: expect.any(Array),
		});
		expect(await rpc("mcp/listCredentials")).toMatchObject({
			items: [{ lastUsedAt: now.toISOString() }],
		});
		await rpc("mcp/revokeCredential", { id: credential.id });
		await expect(client.ping()).rejects.toMatchObject({ code: 401 });
	} finally {
		await client.close();
	}
});

it("签发时只接受有效的文件夹与未来的有效期，列表展示授权信息", async () => {
	const root = await folder();
	const file = crypto.randomUUID();
	await db.insert(driveNodes).values({
		id: file,
		type: "file",
		name: file,
		nameNormalized: file,
		createdById: owner,
	});
	const expiresAt = "2099-01-01T00:00:00.000Z";
	const input = {
		name: "写入",
		permission: "readWrite",
		expiresAt,
		rootNodeId: root.id,
	};
	const {
		credential: { id },
	} = await issue(input);
	expect(await rpc("mcp/listCredentials")).toMatchObject({
		items: expect.arrayContaining([
			expect.objectContaining({
				...input,
				id,
				scopedToRoot: true,
				rootNodeName: root.name,
			}),
		]),
	});
	await rpc(
		"mcp/createCredential",
		{ ...input, expiresAt: "2000-01-01T00:00:00Z" },
		cookie,
		400,
	);
	await rpc(
		"mcp/createCredential",
		{ ...input, rootNodeId: file },
		cookie,
		400,
	);
	await rpc(
		"mcp/createCredential",
		{ ...input, rootNodeId: crypto.randomUUID() },
		cookie,
		404,
	);
	await space.moveToTrash({ nodeIds: [root.id] });
	await rpc("mcp/createCredential", input, cookie, 404);
});

it("只允许本人管理，明文只返回一次，签发和撤销记录操作者与凭据标识", async () => {
	await rpc("mcp/listCredentials", undefined, "", 401);
	const { credential, token } = await issue();
	expect(token).toMatch(/^mcp_.{40,}$/);
	expect(credential.tokenPrefix).toBe(token.slice(0, 12));
	const listed = await rpc("mcp/listCredentials");
	expect(listed).toMatchObject({
		items: [
			{
				...credential,
				permission: "read",
				scopedToRoot: false,
				status: "active",
				lastUsedAt: null,
			},
		],
	});
	expect(JSON.stringify(listed)).not.toContain(token);
	expect(JSON.stringify(listed)).not.toContain("tokenHash");
	expect(await rpc("mcp/listCredentials", undefined, otherCookie)).toEqual({
		items: [],
	});
	const { id } = credential;
	await rpc("mcp/revokeCredential", { id }, otherCookie, 404);
	expect(await rpc("mcp/revokeCredential", { id })).toEqual({ ok: true });
	expect(await rpc("mcp/listCredentials")).toMatchObject({
		items: [{ id, status: "revoked" }],
	});
	const logs = await db
		.select()
		.from(auditLogs)
		.where(eq(auditLogs.resourceId, id));
	expect(logs.map((log) => log.action).sort()).toEqual([
		"mcp.credential_create",
		"mcp.credential_revoke",
	]);
	for (const log of logs)
		expect(log).toMatchObject({
			actorId: owner,
			metadata: { source: "mcp", credentialId: id },
		});
	expect(JSON.stringify(logs)).not.toContain(token);
});
