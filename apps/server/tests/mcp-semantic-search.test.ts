import { once } from "node:events";
import { resolve } from "node:path";
import {
	AI_CONFIG_SETTING_KEY,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	createAiModule,
	DEFAULT_AI_CONFIG_STORED,
} from "@cloudstorage/api/ai";
import { getDefaultConnection } from "@cloudstorage/api/lib/nodes";
import { createAuth } from "@cloudstorage/auth";
import {
	aiDocumentChunks,
	aiDocumentIndexes,
	appSettings,
	auditLogs,
	createDb,
	driveNodes,
	eq,
	mcpCredentials,
	storageConnections,
	user,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { resolveEnv } from "../../../scripts/lib/env";
import { createApp } from "../src/app";
import type { Services } from "../src/services";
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
const ai = createAiModule({ db, encryptionKey: env.STORAGE_ENCRYPTION_KEY });
const owner = `search_${crypto.randomUUID().slice(0, 8)}`;
const model = `model-${owner}`;
const config = {
	...DEFAULT_AI_CONFIG_STORED,
	enabled: true,
	embedding: {
		...DEFAULT_AI_CONFIG_STORED.embedding,
		baseUrl: "https://model.example/v1",
		model,
	},
};
const requests: string[] = [];
let duringEmbedding: (() => Promise<Response | undefined>) | undefined;
let deps: Services;
const vector = (axis: number) =>
	Array.from({ length: AI_EMBEDDING_COLUMN_DIMENSIONS }, (_, i) =>
		Number(i === axis),
	);
let server: ReturnType<typeof serve>;
let endpoint: URL;
let previous: typeof appSettings.$inferSelect | undefined;
let root: string;
let client: Client;
let token: string;

beforeAll(async () => {
	[previous] = await db
		.select()
		.from(appSettings)
		.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
	await db.insert(user).values({
		id: owner,
		name: owner,
		username: owner,
		email: `${owner}@example.test`,
	});
	if (!(await getDefaultConnection(db)))
		await db.insert(storageConnections).values({
			id: owner,
			name: owner,
			type: "local",
			isDefault: true,
		});
	deps = {
		env,
		db,
		auth: createAuth(env, db),
		storage: createMemoryStorageService(),
		queue: createMemoryQueuePort(),
		redis: null,
		redisClient: null,
		queueConnection: null as unknown as Services["queueConnection"],
		mailer: {} as Services["mailer"],
		async close() {},
		async aiFetch(input, init) {
			requests.push(String(input));
			const response = await duringEmbedding?.();
			if (response) return response;
			const body = JSON.parse(String(init?.body));
			return Response.json({
				model: body.model,
				data: [{ index: 0, embedding: vector(0) }],
			});
		},
	};
	const app = createApp(deps);
	server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("无法启动 MCP 测试服务");
	endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`);
});

async function node(
	name: string,
	parentId: string | null,
	type: "folder" | "file" = "folder",
) {
	const id = crypto.randomUUID();
	await db.insert(driveNodes).values({
		id,
		name,
		nameNormalized: name.toLowerCase(),
		parentId,
		parentKey: parentId ?? "root",
		type,
		createdById: owner,
	});
	return id;
}

async function document(
	parentId: string,
	name: string,
	content: string,
	axis = 0,
) {
	const nodeId = await node(name, parentId, "file");
	await db.insert(aiDocumentIndexes).values({
		nodeId,
		status: "ready",
		embeddingModel: model,
		embeddingDimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
		chunkCount: 1,
	});
	await db.insert(aiDocumentChunks).values({
		id: crypto.randomUUID(),
		nodeId,
		content,
		tokenCount: 5,
		chunkIndex: 0,
		locator: { kind: "text", lineStart: 1, lineEnd: 2, excerpt: content },
		embedding: vector(axis),
	});
	return nodeId;
}

beforeEach(async () => {
	requests.length = 0;
	duringEmbedding = undefined;
	await db
		.delete(appSettings)
		.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
	root = await node(owner, null);
	token = crypto.randomUUID();
	await db.insert(mcpCredentials).values({
		id: crypto.randomUUID(),
		userId: owner,
		name: "检索",
		tokenHash: sha256Hex(token),
		tokenPrefix: token.slice(0, 8),
		permission: "read",
		scopedToRoot: true,
		rootNodeId: root,
	});
	await connect();
});

async function connect() {
	client = new Client({ name: "search-test", version: "1.0" });
	await client.connect(
		new StreamableHTTPClientTransport(endpoint, {
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		}),
	);
}

afterEach(async () => {
	await client.close();
	await db.delete(mcpCredentials).where(eq(mcpCredentials.userId, owner));
	await db.delete(auditLogs).where(eq(auditLogs.actorId, owner));
	await db.delete(driveNodes).where(eq(driveNodes.createdById, owner));
});

afterAll(async () => {
	server?.close();
	await db
		.delete(appSettings)
		.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
	if (previous) await db.insert(appSettings).values(previous);
	await db.delete(storageConnections).where(eq(storageConnections.id, owner));
	await db.delete(user).where(eq(user.id, owner));
	await db.$client.end();
});

function search(args: Record<string, unknown> = {}) {
	return client.callTool({
		name: "semantic_search",
		arguments: { query: "quartz", ...args },
	});
}

it("只读凭据仅配向量化模型即可检索，返回沙箱相对路径、摘录、定位与双路融合得分", async () => {
	await ai.updateConfig(config);
	const folder = await node("资料", root);
	await document(folder, "说明.txt", "quartz 晶体");
	await document(
		await node(`外部-${owner}`, null),
		"秘密.txt",
		"quartz 外部正文",
	);
	const result = await search();
	expect(result.structuredContent).toEqual({
		hits: [
			{
				path: "资料/说明.txt",
				excerpt: "quartz 晶体",
				locator: { kind: "text", lineStart: 1, lineEnd: 2 },
				score: 2 / 61,
			},
		],
	});
	expect(JSON.stringify(result)).not.toMatch(/外部|秘密/);
	expect(requests).toEqual(["https://model.example/v1/embeddings"]);
});

it("可按相对路径或节点标识缩小到子树或单文件，不能穿越、混用或覆盖范围", async () => {
	await ai.updateConfig(config);
	const folder = await node("资料", root);
	const file = await document(folder, "说明.txt", "quartz 晶体");
	await document(folder, "其他.txt", "quartz 材料");
	await document(root, "顶层.txt", "quartz 顶层");
	const outside = await document(
		await node(`外部-${owner}`, null),
		"秘密.txt",
		"quartz 外部正文",
	);
	const trashed = await document(folder, "已删除.txt", "quartz 已删除");
	await db
		.update(driveNodes)
		.set({ deletedAt: new Date() })
		.where(eq(driveNodes.id, trashed));
	for (const args of [{ path: "资料" }, { nodeId: folder }]) {
		const result = await search(args);
		expect(result.structuredContent).toMatchObject({
			hits: expect.arrayContaining([
				expect.objectContaining({ path: "资料/说明.txt" }),
				expect.objectContaining({ path: "资料/其他.txt" }),
			]),
		});
		expect(result.structuredContent).toMatchObject({ hits: [{}, {}] });
		expect(JSON.stringify(result)).not.toMatch(/顶层|已删除|外部/);
	}
	for (const args of [{ path: "资料/说明.txt" }, { nodeId: file }]) {
		expect((await search(args)).structuredContent).toMatchObject({
			hits: [{ path: "资料/说明.txt" }],
		});
	}
	for (const args of [
		{ path: "../秘密.txt" },
		{ path: "/资料" },
		{ path: "资料/已删除.txt" },
		{ nodeId: outside },
		{ nodeId: trashed },
		{ path: "", nodeId: file },
		{ scopeType: "workspace" },
		{ scope: { scopeType: "workspace" } },
		{ rootNodeId: null },
	]) {
		expect(await search(args)).toMatchObject({ isError: true });
	}
	expect(requests).toHaveLength(4);
});

it("向量化模型可用时，失效的对话密钥不影响检索，两路均未达标则返回空列表", async () => {
	await db.insert(appSettings).values({
		key: AI_CONFIG_SETTING_KEY,
		value: { ...config, chat: { ...config.chat, apiKeyEncrypted: "invalid" } },
	});
	await document(root, "无关.txt", "完全无关", 1);
	expect((await search()).structuredContent).toEqual({ hits: [] });
	expect(requests).toEqual(["https://model.example/v1/embeddings"]);
});

async function verifyFileAccess() {
	await db
		.update(mcpCredentials)
		.set({ permission: "readWrite" })
		.where(eq(mcpCredentials.userId, owner));
	const path = "回读.txt";
	const content = "检索降级期间仍可读写";
	expect(
		await client.callTool({
			name: "write_text_file",
			arguments: { path, content },
		}),
	).toMatchObject({ structuredContent: { path } });
	expect(
		await client.callTool({ name: "read_file_text", arguments: { path } }),
	).toMatchObject({ structuredContent: { path, text: content } });
}

it.each([
	["关闭", { ...config, enabled: false }, "尚未启用"],
	[
		"缺少向量化模型",
		{ ...config, embedding: { ...config.embedding, model: "" } },
		"向量化模型",
	],
	[
		"向量维度不符",
		{ ...config, embedding: { ...config.embedding, dimensions: 1536 } },
		"向量维度",
	],
	[
		"向量化密钥失效",
		{
			...config,
			embedding: { ...config.embedding, apiKeyEncrypted: "invalid" },
		},
		"向量化模型",
	],
] as const)(
	"AI %s 时可握手和列出工具，仅检索报错，模型零外发",
	async (_, value, message) => {
		await db.insert(appSettings).values({ key: AI_CONFIG_SETTING_KEY, value });
		await document(root, "文档.txt", "quartz 内容");
		await client.close();
		await connect();
		await client.ping();
		expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
			"semantic_search",
		);
		expect(await search()).toMatchObject({
			isError: true,
			content: [{ type: "text", text: expect.stringContaining(message) }],
		});
		await verifyFileAccess();
		expect(requests).toHaveLength(0);
	},
);

it("向量化期间子文件夹被移出授权范围，两路召回都不再包含该文件夹", async () => {
	await ai.updateConfig(config);
	const outside = await node(`外部-${owner}`, null);
	const folder = await node("资料", root);
	await document(folder, "说明.txt", "quartz 内容");
	duringEmbedding = async () => {
		await db
			.update(driveNodes)
			.set({ parentId: outside, parentKey: outside })
			.where(eq(driveNodes.id, folder));
		return undefined;
	};
	expect((await search({ nodeId: folder })).structuredContent).toEqual({
		hits: [],
	});
	expect(requests).toHaveLength(1);
});

it("两路分别门控，排除未就绪、错维和回收站，切换同维模型后只查新索引", async () => {
	await ai.updateConfig(config);
	await document(root, "语义.txt", "晶体");
	await document(root, "关键词.txt", "quartz", 1);
	const failed = await document(root, "失败.txt", "quartz");
	const wrong = await document(root, "错维.txt", "quartz");
	const deleted = await document(root, "回收站.txt", "quartz");
	await db
		.update(aiDocumentIndexes)
		.set({ status: "failed" })
		.where(eq(aiDocumentIndexes.nodeId, failed));
	await db
		.update(aiDocumentIndexes)
		.set({ embeddingDimensions: 1536 })
		.where(eq(aiDocumentIndexes.nodeId, wrong));
	await db
		.update(driveNodes)
		.set({ deletedAt: new Date() })
		.where(eq(driveNodes.id, deleted));
	expect((await search()).structuredContent).toMatchObject({
		hits: [
			{ path: "语义.txt", score: 1 / 61 },
			{ path: "关键词.txt", score: 1 / 61 },
		],
	});
	const next = `${model}-v2`;
	await ai.updateConfig({
		...config,
		embedding: { ...config.embedding, model: next },
	});
	expect((await search()).structuredContent).toEqual({ hits: [] });
	expect(requests).toHaveLength(1);
	const current = await document(root, "新模型.txt", "quartz");
	await db
		.update(aiDocumentIndexes)
		.set({ embeddingModel: next })
		.where(eq(aiDocumentIndexes.nodeId, current));
	expect((await search()).structuredContent).toMatchObject({
		hits: [{ path: "新模型.txt", score: 2 / 61 }],
	});
});

it("全空间凭据按文件空间根目录返回相对路径，仍排除回收站", async () => {
	await db
		.update(mcpCredentials)
		.set({ scopedToRoot: false, rootNodeId: null, permission: "readWrite" })
		.where(eq(mcpCredentials.userId, owner));
	await ai.updateConfig(config);
	await document(root, "说明.txt", "quartz");
	const deleted = await document(root, "已删除.txt", "quartz");
	await db
		.update(driveNodes)
		.set({ deletedAt: new Date() })
		.where(eq(driveNodes.id, deleted));
	expect((await search()).structuredContent).toMatchObject({
		hits: [{ path: `${owner}/说明.txt` }],
	});
});

it("向量化接口返回错维向量时提示维度不符，接口报错时不透传上游原文", async () => {
	await ai.updateConfig(config);
	await document(root, "说明.txt", "quartz");
	duringEmbedding = async () =>
		Response.json({ model, data: [{ index: 0, embedding: [1, 0] }] });
	expect(await search()).toMatchObject({
		isError: true,
		content: [{ type: "text", text: expect.stringContaining("维度") }],
	});
	duringEmbedding = async () =>
		Response.json(
			{ error: { message: "内部地址或敏感信息" } },
			{ status: 401 },
		);
	const result = await search();
	expect(result.isError).toBe(true);
	expect(JSON.stringify(result)).not.toContain("敏感信息");
	await verifyFileAccess();
	expect(requests).toHaveLength(2);
});
