import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import {
	AI_CONFIG_SETTING_KEY,
	AI_STALE_INDEXING_TIMEOUT_MS,
	registerDocumentExtractor,
} from "@cloudstorage/api/ai";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { createAuth } from "@cloudstorage/auth";
import {
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	aiDocumentChunks,
	aiDocumentIndexes,
	and,
	appSettings,
	createDb,
	driveNodes,
	eq,
	mcpCredentials,
	ne,
	objectPlacements,
	storageConnections,
	user,
} from "@cloudstorage/db";
import { encryptSecret, sha256Hex } from "@cloudstorage/storage";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from "vitest";
import { resolveEnv } from "../../../scripts/lib/env";
import {
	buildDocxBuffer,
	buildMultiPagePdfBuffer,
} from "../../../tests/e2e/helpers/doc-fixtures";
import { createApp } from "../src/app";
import type { Services } from "../src/services";
import { handleWorkerJob } from "../src/worker";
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
const storage = createMemoryStorageService();
const queue = createMemoryQueuePort();
const aiFetch = vi.fn(async () => {
	throw new Error("禁止外发");
});
const deps: Services = {
	now: () => new Date(),
	db,
	env,
	storage,
	queue,
	aiFetch,
	auth: createAuth(env, db),
	redis: null,
	redisClient: null,
	queueConnection: null as unknown as Services["queueConnection"],
	mailer: {} as Services["mailer"],
	async close() {},
};
const space = createFileSpace(deps);
const owner = crypto.randomUUID();
const token = crypto.randomUUID();
const setting = eq(appSettings.key, AI_CONFIG_SETTING_KEY);
let original: typeof appSettings.$inferSelect | undefined;
let rootId: string;
let server: ReturnType<typeof serve>;
let client: Client;
let endpoint: URL;
async function connect() {
	const connected = new Client({ name: "read-test", version: "1.0" });
	await connected.connect(
		new StreamableHTTPClientTransport(endpoint, {
			requestInit: { headers: { authorization: `Bearer ${token}` } },
		}),
	);
	return connected;
}
async function folder(name: string, parentId: string | null = rootId) {
	return space.createFolder({ name, parentId, actorId: owner });
}
async function file(name: string, content: string | Buffer, parentId = rootId) {
	const { node } = await space.commitFile({
		name,
		parentId,
		actorId: owner,
		source: { kind: "bytes", content: Buffer.from(content) },
	});
	if (!node) throw new Error("无法创建测试文件");
	return node;
}
beforeAll(async () => {
	[original] = await db.select().from(appSettings).where(setting);
	await db
		.insert(user)
		.values({ id: owner, name: owner, email: `${owner}@example.test` });
	const [existing] = await db
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.isDefault, true));
	if (!existing)
		await db
			.insert(storageConnections)
			.values({ id: owner, name: "MCP 测试", type: "local", isDefault: true });
	const app = createApp(deps);
	server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string")
		throw new Error("无法启动 MCP 服务");
	endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`);
	rootId = (await folder(owner, null)).id;
	await db.insert(mcpCredentials).values({
		id: owner,
		userId: owner,
		permission: "read",
		name: "读取",
		scopedToRoot: true,
		rootNodeId: rootId,
		tokenPrefix: token.slice(0, 12),
		tokenHash: sha256Hex(token),
	});
	client = await connect();
});
beforeEach(async () => {
	await db.delete(appSettings).where(setting);
	aiFetch.mockClear();
});
afterEach(async () => {
	await db
		.delete(driveNodes)
		.where(and(eq(driveNodes.createdById, owner), ne(driveNodes.id, rootId)));
	storage.clear();
	queue.clear();
	expect(aiFetch).not.toHaveBeenCalled();
});
afterAll(async () => {
	await client?.close();
	server?.close();
	await db.delete(appSettings).where(setting);
	if (original) await db.insert(appSettings).values(original);
	await db.delete(driveNodes).where(eq(driveNodes.id, rootId));
	await db.delete(storageConnections).where(eq(storageConnections.id, owner));
	await db.delete(user).where(eq(user.id, owner));
	await db.$client.end();
});
function call(name: string, args: Record<string, unknown> = {}) {
	return client.callTool({ name, arguments: args });
}
it("按大小翻页浏览目录，返回相对路径、元数据与文档索引状态，排除回收站", async () => {
	const docs = await folder("Docs");
	await file("a.txt", "1", docs.id);
	const b = await file("b.md", "abc", docs.id);
	const deleted = await file("c.txt", "abcd", docs.id);
	await space.moveToTrash({ nodeIds: [deleted.id] });
	await db
		.insert(aiDocumentIndexes)
		.values({ nodeId: b.id, status: "pending" });
	const args = { path: "docs", sort: "size", direction: "desc", limit: 1 };
	expect(await call("list_directory", args)).toMatchObject({
		structuredContent: {
			items: [
				{
					id: b.id,
					name: "b.md",
					path: "Docs/b.md",
					type: "file",
					size: 3,
					indexStatus: "pending",
				},
			],
			nextOffset: 1,
		},
	});
	expect(await call("list_directory", { ...args, offset: 1 })).toMatchObject({
		structuredContent: {
			items: [{ path: "Docs/a.txt", indexStatus: "unindexed" }],
			nextOffset: null,
		},
	});
});

it("仅按子树内展示名做字面搜索，可按标识查看元数据，拒绝越界和回收站", async () => {
	const docs = await folder("Docs");
	const outside = await folder(crypto.randomUUID(), null);
	const report = await file("Report_1.md", "abc", docs.id);
	const trash = await file("report_2.md", "def", docs.id);
	await space.moveToTrash({ nodeIds: [trash.id] });
	await file("Report_3.md", "outside", outside.id);
	await file("reportA1.md", "report_ 正文", docs.id);
	const expected = {
		id: report.id,
		path: "Docs/Report_1.md",
		size: 3,
		extension: "md",
		updatedAt: expect.any(String),
	};
	expect(await call("get_file_info", { nodeId: report.id })).toMatchObject({
		structuredContent: expected,
	});
	expect(await call("search_files", { query: "report_" })).toMatchObject({
		structuredContent: { items: [expected] },
	});
	for (const name of ["get_file_info", "search_files", "list_directory"]) {
		for (const target of [
			{ path: "../Docs" },
			{ nodeId: outside.id },
			{ nodeId: trash.id },
			{ path: "Docs", nodeId: outside.id },
		]) {
			expect(
				await call(
					name,
					name === "search_files" ? { ...target, query: "report" } : target,
				),
			).toMatchObject({ isError: true });
		}
	}
	await space.move({ nodeIds: [docs.id], targetParentId: outside.id });
	expect(await call("get_file_info", { nodeId: report.id })).toMatchObject({
		isError: true,
	});
	expect(await call("search_files", { query: "report" })).toMatchObject({
		structuredContent: { items: [] },
	});
});

function read(path: string, args: Record<string, unknown> = {}) {
	return call("read_file_text", { path, ...args });
}
it("纯文本、Markdown 与代码按 Unicode 字符或行续读，保留换行和空行，拒绝越界与无效 UTF-8", async () => {
	for (const name of ["a.txt", "b.md", "c.ts"]) {
		await file(name, "中🦊x\r\n\n尾");
		expect(await read(name, { limit: 2 })).toMatchObject({
			structuredContent: { text: "中🦊", nextOffset: 2 },
		});
		expect(await read(name, { offset: 2 })).toMatchObject({
			structuredContent: { text: "x\r\n\n尾", nextOffset: null },
		});
		expect(await read(name, { unit: "line", limit: 2 })).toMatchObject({
			structuredContent: { text: "中🦊x\r\n\n", nextOffset: 2 },
		});
		expect(await read(name, { unit: "line", offset: 2 })).toMatchObject({
			structuredContent: { text: "尾", nextOffset: null },
		});
	}
	await file("invalid.txt", Buffer.from([0xff]));
	await file("photo.bin", "abc");
	const trash = await file("deleted.txt", "abc");
	await space.moveToTrash({ nodeIds: [trash.id] });
	const outside = await file(
		"secret.txt",
		"外部",
		(await folder(crypto.randomUUID(), null)).id,
	);
	for (const path of [
		"../a.txt",
		"invalid.txt",
		"photo.bin",
		"deleted.txt",
		"",
	])
		expect(await read(path)).toMatchObject({ isError: true });
	expect(await call("read_file_text", { nodeId: outside.id })).toMatchObject({
		isError: true,
	});
	expect(queue.jobs).toEqual([]);
});

async function configure(
	embedding: Record<string, unknown> = {},
	enabled = true,
	chat: Record<string, unknown> = {},
) {
	const value = {
		enabled,
		chat,
		embedding: {
			model: "current",
			baseUrl: "https://model.invalid",
			dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
			...embedding,
		},
		retrieval: { maxFileSizeMb: 6 },
	};
	await db
		.insert(appSettings)
		.values({ key: AI_CONFIG_SETTING_KEY, value })
		.onConflictDoUpdate({ target: appSettings.key, set: { value } });
}
it.each(["pdf", "docx"] as const)(
	"复用旧模型 %s 分块，保留边界、定位和重叠提示，末页不回源",
	async (kind) => {
		const name = `old.${kind}`;
		const { id: nodeId } = await file(name, "");
		await db
			.delete(objectPlacements)
			.where(eq(objectPlacements.nodeId, nodeId));
		await db.insert(aiDocumentIndexes).values({
			nodeId,
			status: "ready",
			embeddingModel: "legacy",
			chunkCount: 2,
		});
		const locator =
			kind === "pdf"
				? { kind, pageStart: 1, pageEnd: 2, excerpt: "摘录" }
				: { kind, paragraphStart: 3, paragraphEnd: 4, excerpt: "摘录" };
		await db.insert(aiDocumentChunks).values(
			[1, 0].map((chunkIndex) => ({
				nodeId,
				id: crypto.randomUUID(),
				chunkIndex,
				content: chunkIndex ? "重叠乙" : "甲重叠",
				tokenCount: 3,
				locator,
				embedding: Array(AI_EMBEDDING_COLUMN_DIMENSIONS).fill(0),
			})),
		);
		await configure();
		const first = { chunkIndex: 0, content: "甲重叠", locator };
		const second = { chunkIndex: 1, content: "重叠乙", locator };
		expect(await read(name, { limit: 1 })).toMatchObject({
			structuredContent: {
				source: "index",
				chunks: [first],
				nextOffset: 1,
				overlapHint: expect.stringContaining("80"),
			},
		});
		await configure({}, false);
		expect(await read(name, { offset: 1 })).toMatchObject({
			structuredContent: { chunks: [second], nextOffset: null },
		});
		expect(await read(name)).toMatchObject({
			structuredContent: { chunks: [first, second], nextOffset: null },
		});
		expect(await read(name, { offset: 2 })).toMatchObject({
			structuredContent: { chunks: [], nextOffset: null },
		});
		const missing = await file(
			"other.docx",
			await buildDocxBuffer(["独立文档"]),
		);
		await db
			.insert(aiDocumentIndexes)
			.values({ nodeId: missing.id, status: "ready", chunkCount: 2 });
		expect(await read(missing.name)).toMatchObject({
			structuredContent: { source: "local", chunks: [{ content: "独立文档" }] },
		});
		expect(queue.jobs).toEqual([]);
	},
);

const MB = 1024 * 1024;
it("小文件与超限文件均直接返回 skipped 原因，不读取对象或入队", async () => {
	const small = await file("scan.pdf", "bad");
	const big = await file("large.docx", Buffer.alloc(5 * MB + 1));
	await configure();
	const get = vi.spyOn(storage, "adapterFor");
	try {
		for (const node of [small, big]) {
			await db.insert(aiDocumentIndexes).values({
				nodeId: node.id,
				status: "skipped",
				error: "没有可提取的正文",
			});
			expect(await read(node.name)).toMatchObject({
				structuredContent: { status: "skipped", reason: "没有可提取的正文" },
			});
		}
		expect(get).not.toHaveBeenCalled();
		expect(queue.jobs).toEqual([]);
	} finally {
		get.mockRestore();
	}
});

it("AI 关闭时本地提取恰好 5 MB 的 PDF，ready 缺分块的 DOCX 也能分页续读", async () => {
	const pdf = buildMultiPagePdfBuffer([["TestFile"]]);
	const padded = Buffer.concat([pdf, Buffer.alloc(5 * MB - pdf.length, 32)]);
	await file("local.pdf", padded);
	const docx = await file(
		"local.docx",
		await buildDocxBuffer(["甲".repeat(600), "第二段"]),
	);
	await db
		.insert(aiDocumentIndexes)
		.values({ nodeId: docx.id, status: "ready", chunkCount: 3 });
	expect(await read("local.pdf")).toMatchObject({
		structuredContent: {
			source: "local",
			chunks: [{ content: "TestFile", locator: { kind: "pdf", pageStart: 1 } }],
			nextOffset: null,
		},
	});
	expect(await read("local.docx", { limit: 1 })).toMatchObject({
		structuredContent: {
			source: "local",
			chunks: [{ locator: { kind: "docx", paragraphStart: 1 } }],
			nextOffset: 1,
		},
	});
	expect(await read("local.docx", { offset: 1 })).toMatchObject({
		structuredContent: {
			chunks: [
				{
					content: expect.stringContaining("第二段"),
					locator: { paragraphEnd: 2 },
				},
			],
			nextOffset: null,
		},
	});
	expect(queue.jobs).toEqual([]);
});

it("跨客户端互斥提取，成功、失败和中止后释放许可并清理临时目录", async () => {
	const temp = await mkdtemp(resolve(tmpdir(), "mcp-read-"));
	const other = await connect();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let active = 0;
	let peak = 0;
	const restore = registerDocumentExtractor("pdf", async (ctx) => {
		active++;
		peak = Math.max(active, peak);
		try {
			const work = await mkdtemp(resolve(temp, "extract-"));
			ctx.registerTempFile(work);
			await writeFile(resolve(work, "part"), "临时正文");
			if (ctx.nodeName === "abort.pdf") {
				started.resolve();
				await release.promise;
			}
			if (ctx.nodeName === "fail.pdf") throw new Error("提取失败");
			return { status: "ok", kind: "pdf", chunks: [] };
		} finally {
			active--;
		}
	});
	try {
		const scan = await file("scan.pdf", "scan");
		for (const name of ["abort.pdf", "fail.pdf", "ok.pdf"])
			await file(name, "test");
		const pending = other
			.callTool({ name: "read_file_text", arguments: { path: "abort.pdf" } })
			.catch(() => null);
		await started.promise;
		const access = vi.spyOn(storage, "adapterFor");
		const second = read("fail.pdf");
		const waiting = read(scan.name);
		try {
			// 在第一个提取器仍占用许可时，第二个请求连对象都不应打开。
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(access).not.toHaveBeenCalled();
			await db
				.insert(aiDocumentIndexes)
				.values({ nodeId: scan.id, status: "skipped", error: "扫描件" });
		} finally {
			access.mockRestore();
			await other.close();
			release.resolve();
			await pending;
		}
		expect(await second).toMatchObject({ isError: true });
		expect(await waiting).toMatchObject({
			structuredContent: { status: "skipped", reason: "扫描件" },
		});
		expect(await read("ok.pdf")).toMatchObject({
			structuredContent: { source: "local" },
		});
		expect(peak).toBe(1);
		expect(await readdir(temp)).toEqual([]);
	} finally {
		release.resolve();
		await other.close();
		restore();
		await rm(temp, { recursive: true, force: true });
	}
});

it("超过 5 MB 不现场解析，AI 关闭、模型缺失、维度不符和超过后台上限均说明原因且不入队", async () => {
	await file("large.pdf", Buffer.alloc(5 * MB + 1));
	await file("too-big.docx", Buffer.alloc(6 * MB + 1));
	const access = vi.spyOn(storage, "adapterFor");
	try {
		const cases: [Record<string, unknown>, boolean, string, RegExp][] = [
			[{}, false, "large.pdf", /AI.*未启用/],
			[{ model: " " }, true, "large.pdf", /向量化模型/],
			[{ baseUrl: "" }, true, "large.pdf", /向量化模型/],
			[{ dimensions: 1536 }, true, "large.pdf", /维度/],
			[{}, true, "too-big.docx", /6 ?MB/],
		];
		for (const [embedding, enabled, name, reason] of cases) {
			await configure(embedding, enabled);
			expect(await read(name)).toMatchObject({
				isError: true,
				content: [{ text: expect.stringMatching(reason) }],
			});
		}
		expect(access).not.toHaveBeenCalled();
		expect(queue.jobs).toEqual([]);
	} finally {
		access.mockRestore();
	}
});

it("向量化密钥失效时拒绝大文档索引，不抢占状态，修复后可立即入队", async () => {
	const pdf = await file("invalid-key.pdf", Buffer.alloc(5 * MB + 1));
	await configure({ apiKeyEncrypted: encryptSecret("test", "old-key") });
	expect(await read(pdf.name)).toMatchObject({
		isError: true,
		content: [{ text: expect.stringContaining("向量化模型") }],
	});
	expect(queue.jobs).toEqual([]);
	expect(
		await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, pdf.id)),
	).toEqual([]);
	await configure();
	expect(await read(pdf.name)).toMatchObject({
		structuredContent: { status: "pending" },
	});
	expect(queue.jobs).toHaveLength(1);
});

it("入队后关闭 AI，Worker 放弃的任务在重新开启后能立即补投", async () => {
	const node = await file("retry.pdf", Buffer.alloc(5 * MB + 1));
	await configure();
	const pending = { structuredContent: { status: "pending" } };
	expect(await read(node.name)).toMatchObject(pending);
	expect(queue.jobs).toHaveLength(1);
	queue.clear();
	await configure({}, false);
	await handleWorkerJob(deps, { name: "ai.index", data: { nodeId: node.id } });
	expect(queue.jobs).toEqual([]);
	await configure();
	expect(await read(node.name)).toMatchObject(pending);
	expect(queue.jobs).toHaveLength(1);
});

it("对话密钥失效时大文档仍能入队，Worker 仅调用向量化模型，随后直接回读索引", async () => {
	const pdf = buildMultiPagePdfBuffer([["WorkerIndex"]]);
	const node = await file(
		"worker.pdf",
		Buffer.concat([pdf, Buffer.alloc(5 * MB + 1 - pdf.length, 32)]),
	);
	await configure(
		{
			apiKeyEncrypted: encryptSecret(
				"embedding-key",
				env.STORAGE_ENCRYPTION_KEY,
			),
		},
		true,
		{ apiKeyEncrypted: "invalid" },
	);
	expect(await read(node.name)).toMatchObject({
		structuredContent: { status: "pending" },
	});
	const [job] = queue.jobs;
	if (!job) throw new Error("缺少索引任务");
	expect(job).toMatchObject({ name: "ai.index", payload: { nodeId: node.id } });
	const workerFetch = vi.fn(
		async (_url: string | URL | Request, _init?: RequestInit) =>
			Response.json({
				model: "current",
				data: [
					{
						index: 0,
						embedding: Array(AI_EMBEDDING_COLUMN_DIMENSIONS).fill(1),
					},
				],
			}),
	);
	await handleWorkerJob(
		{ ...deps, aiFetch: workerFetch },
		{ name: job.name, data: job.payload },
	);
	expect(workerFetch).toHaveBeenCalledTimes(1);
	const [url, init] = workerFetch.mock.calls[0] ?? [];
	expect(String(url)).toMatch(/\/embeddings$/);
	expect(new Headers(init?.headers).get("authorization")).toBe(
		"Bearer embedding-key",
	);
	expect(await read(node.name)).toMatchObject({
		structuredContent: {
			source: "index",
			chunks: [
				{ content: "WorkerIndex", locator: { kind: "pdf", pageStart: 1 } },
			],
			nextOffset: null,
		},
	});
	expect(queue.jobs).toHaveLength(1);
});

it.each(["pending", "indexing"] as const)(
	"大文档 %s 未超时不重复入队，超时后并发续读仅补投一次",
	async (status) => {
		const node = await file("stale.pdf", Buffer.alloc(5 * MB + 1));
		await configure();
		await db.insert(aiDocumentIndexes).values({ nodeId: node.id, status });
		const pending = { structuredContent: { status: "pending" } };
		expect(await read(node.name)).toMatchObject(pending);
		expect(queue.jobs).toEqual([]);
		await db
			.update(aiDocumentIndexes)
			.set({
				updatedAt: new Date(Date.now() - AI_STALE_INDEXING_TIMEOUT_MS - 1000),
			})
			.where(eq(aiDocumentIndexes.nodeId, node.id));
		for (const result of await Promise.all([read(node.name), read(node.name)]))
			expect(result).toMatchObject(pending);
		expect(queue.jobs).toHaveLength(1);
	},
);

it("仅配置向量化模型时，5 MB 多一字节及后台上限等值按节点去重投递，失败可重试", async () => {
	const pdf = await file("large.pdf", Buffer.alloc(5 * MB + 1));
	const docx = await file("large.docx", Buffer.alloc(6 * MB));
	await configure();
	const access = vi.spyOn(storage, "adapterFor");
	try {
		const pending = {
			structuredContent: {
				status: "pending",
				message: expect.stringContaining("稍后重试"),
			},
		};
		const results = await Promise.all([read(pdf.name), read(pdf.name)]);
		for (const result of results) expect(result).toMatchObject(pending);
		expect(await read(pdf.name)).toMatchObject(pending);
		queue.failNext();
		expect(await read(docx.name)).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("入队失败") }],
		});
		expect(await read(docx.name)).toMatchObject(pending);
		expect(queue.jobs).toMatchObject(
			[pdf, docx].map(({ id }) => ({
				name: "ai.index",
				payload: { nodeId: id },
			})),
		);
		expect(access).not.toHaveBeenCalled();
	} finally {
		access.mockRestore();
	}
});

it("客户端在读取对象时断开，立即销毁未结束的流并让下一份文档取得许可", async () => {
	await file("stall.pdf", "test");
	await file("next.docx", await buildDocxBuffer(["续读"]));
	const other = await connect();
	const stream = new PassThrough();
	const started = Promise.withResolvers<void>();
	const originalAdapter = storage.adapterFor;
	const access = vi
		.spyOn(storage, "adapterFor")
		.mockImplementationOnce((connection) => {
			const adapter = originalAdapter(connection);
			adapter.getObject = async () => {
				started.resolve();
				return { stream, size: 4, contentLength: 4 };
			};
			return adapter;
		});
	try {
		const pending = other
			.callTool({ name: "read_file_text", arguments: { path: "stall.pdf" } })
			.catch(() => null);
		await started.promise;
		await other.close();
		await pending;
		await vi.waitFor(() => expect(stream.destroyed).toBe(true));
		expect(await read("next.docx")).toMatchObject({
			structuredContent: { source: "local" },
		});
	} finally {
		stream.destroy();
		access.mockRestore();
		await other.close();
	}
});

it("读取对象期间节点被移出沙箱，不向客户端返回正文", async () => {
	const node = await file("scope.txt", "不应返回的资料");
	const outside = await folder(crypto.randomUUID(), null);
	const original = storage.adapterFor;
	const access = vi
		.spyOn(storage, "adapterFor")
		.mockImplementationOnce((connection) => {
			const adapter = original(connection);
			const get = adapter.getObject.bind(adapter);
			adapter.getObject = async (...args) => {
				await space.move({ nodeIds: [node.id], targetParentId: outside.id });
				return get(...args);
			};
			return adapter;
		});
	try {
		const result = await read(node.name);
		expect(result).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("授权范围") }],
		});
		expect(JSON.stringify(result)).not.toContain("不应返回的资料");
	} finally {
		access.mockRestore();
	}
});

it("空文本返回末页，不依赖存储适配器对空字节范围的支持", async () => {
	await file("empty.txt", "");
	const access = vi.spyOn(storage, "adapterFor");
	try {
		expect(await read("empty.txt")).toMatchObject({
			structuredContent: { text: "", nextOffset: null },
		});
		expect(access).not.toHaveBeenCalled();
	} finally {
		access.mockRestore();
	}
});
