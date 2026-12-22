import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
	AI_CONFIG_SETTING_KEY,
	AI_DEFAULT_CHUNK_OVERLAP,
	AI_DEFAULT_CHUNK_SIZE,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	AI_ERROR_CODES,
	classifyAiDocumentKind,
	createAiModule,
	extractDocument,
	type FetchLike,
	isAiError,
	isAiIndexEligibleNode,
} from "@cloudstorage/api/ai";
import type { ApiUser, Context } from "@cloudstorage/api/context";
import { createFileSpace } from "@cloudstorage/api/file-space";
import { aiRouter } from "@cloudstorage/api/routers/ai";
import {
	aiDocumentChunks,
	aiDocumentIndexes,
	appSettings,
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
	user,
} from "@cloudstorage/db";
import { call, ORPCError } from "@orpc/server";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import { handleWorkerJob, recoverStaleAiIndexes } from "../src/worker";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const TEST_ENCRYPTION_KEY = "test-ai-indexing-encryption-key-32b!";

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
	throw new Error("未配置 DATABASE_URL，无法运行文档索引集成测试");
}

function makeUnitVector(seed = 1): number[] {
	const vec = Array.from({ length: AI_EMBEDDING_COLUMN_DIMENSIONS }, () => 0);
	vec[seed % AI_EMBEDDING_COLUMN_DIMENSIONS] = 1;
	return vec;
}

function createEmbeddingFetchMock(counter: {
	calls: number;
	inputs: string[];
}): FetchLike {
	return async (_input, init) => {
		counter.calls += 1;
		const body = init?.body
			? (JSON.parse(String(init.body)) as { input?: string | string[] })
			: {};
		const inputs = Array.isArray(body.input)
			? body.input
			: typeof body.input === "string"
				? [body.input]
				: [];
		counter.inputs.push(...inputs);
		return new Response(
			JSON.stringify({
				model: "text-embedding-3-small",
				data: inputs.map((_, index) => ({
					index,
					embedding: makeUnitVector(index + 1),
				})),
				usage: { prompt_tokens: 10, total_tokens: 10 },
			}),
			{
				status: 200,
				headers: { "Content-Type": "application/json" },
			},
		);
	};
}

describe("文档格式识别、Markdown/纯文本提取与结构感知递归分块", () => {
	it("识别支持格式并预留 PDF/DOCX 扩展点", () => {
		expect(
			classifyAiDocumentKind({
				type: "file",
				name: "README.md",
				extension: "md",
				mimeType: "text/markdown",
			}),
		).toBe("markdown");
		expect(
			classifyAiDocumentKind({
				type: "file",
				name: "app.ts",
				extension: "ts",
				mimeType: "text/plain",
			}),
		).toBe("text");
		expect(
			classifyAiDocumentKind({
				type: "file",
				name: "spec.pdf",
				extension: "pdf",
				mimeType: "application/pdf",
			}),
		).toBe("pdf");
		expect(
			classifyAiDocumentKind({
				type: "file",
				name: "report.docx",
				extension: "docx",
				mimeType:
					"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			}),
		).toBe("docx");

		expect(
			isAiIndexEligibleNode({
				type: "file",
				name: "notes.markdown",
				extension: "markdown",
				mimeType: "text/markdown",
			}),
		).toBe(true);
		expect(
			isAiIndexEligibleNode({
				type: "file",
				name: "notes.txt",
				extension: "txt",
				mimeType: "text/plain",
			}),
		).toBe(true);
		expect(
			isAiIndexEligibleNode({
				type: "folder",
				name: "docs",
				extension: null,
				mimeType: null,
			}),
		).toBe(false);
		expect(
			isAiIndexEligibleNode({
				type: "file",
				name: "photo.png",
				extension: "png",
				mimeType: "image/png",
			}),
		).toBe(false);
	});

	it("Markdown 提取保留标题路径、1-based 行号与摘录，忽略代码块内的 # 注释", async () => {
		const markdown = [
			"# 架构概览",
			"系统运行在单节点 2C 2GB 环境。",
			"",
			"## 存储设计",
			"支持本地与 S3 对象存储。",
			"```python",
			"# 这不是 Markdown 标题",
			"def hello():",
			"    return 'ok'",
			"```",
			"",
			"### 向量存储",
			"使用 PostgreSQL halfvec(1536)。",
		].join("\n");

		const res = await extractDocument({
			nodeName: "arch.md",
			extension: "md",
			mimeType: "text/markdown",
			buffer: Buffer.from(markdown, "utf8"),
		});

		expect(res.status).toBe("ok");
		if (res.status !== "ok") throw new Error("expected ok");
		expect(res.kind).toBe("markdown");
		expect(res.chunks.length).toBeGreaterThanOrEqual(3);

		expect(res.chunks[0]?.locator).toMatchObject({
			kind: "markdown",
			headingPath: ["架构概览"],
			lineStart: 1,
			lineEnd: 2,
		});
		expect(res.chunks[1]?.locator).toMatchObject({
			kind: "markdown",
			headingPath: ["架构概览", "存储设计"],
			lineStart: 4,
			lineEnd: 10,
		});
		// 代码块内 # 注释不得变成独立标题
		expect(
			res.chunks.some(
				(c) =>
					c.locator.kind === "markdown" &&
					c.locator.headingPath.includes("这不是 Markdown 标题"),
			),
		).toBe(false);

		expect(res.chunks[2]?.locator).toMatchObject({
			kind: "markdown",
			headingPath: ["架构概览", "存储设计", "向量存储"],
			lineStart: 12,
			lineEnd: 13,
		});
		for (const [idx, chunk] of res.chunks.entries()) {
			expect(chunk.chunkIndex).toBe(idx);
			expect(chunk.tokenCount).toBeGreaterThan(0);
			expect(chunk.locator.excerpt.length).toBeGreaterThan(0);
		}
	});

	it("纯文本按默认 600 字符上限与 80 字符重叠执行结构感知递归分块并保留准确行号", async () => {
		expect(AI_DEFAULT_CHUNK_SIZE).toBe(600);
		expect(AI_DEFAULT_CHUNK_OVERLAP).toBe(80);

		const lines = Array.from(
			{ length: 40 },
			(_, idx) =>
				`第 ${String(idx + 1).padStart(2, "0")} 行：私人云盘文档检索分块与行号定位测试内容，确保结构边界切分准确且保留上下文重叠。`,
		);
		const text = lines.join("\n");

		const res = await extractDocument({
			nodeName: "long-notes.txt",
			extension: "txt",
			mimeType: "text/plain",
			buffer: Buffer.from(text, "utf8"),
		});

		expect(res.status).toBe("ok");
		if (res.status !== "ok") throw new Error("expected ok");
		expect(res.kind).toBe("text");
		expect(res.chunks.length).toBeGreaterThan(2);

		for (let i = 0; i < res.chunks.length; i += 1) {
			const chunk = res.chunks[i];
			expect(chunk?.chunkIndex).toBe(i);
			expect(chunk?.content.length).toBeLessThanOrEqual(600);
			expect(chunk?.locator.kind).toBe("text");
			if (chunk?.locator.kind === "text") {
				expect(chunk.locator.lineStart).toBeGreaterThanOrEqual(1);
				expect(chunk.locator.lineEnd).toBeGreaterThanOrEqual(
					chunk.locator.lineStart,
				);
				expect(chunk.locator.lineEnd).toBeLessThanOrEqual(40);
			}
		}

		// 验证相邻分块存在重叠内容
		const first = res.chunks[0];
		const second = res.chunks[1];
		expect(first && second).toBeTruthy();
		if (first && second) {
			const tail = first.content.slice(-30);
			expect(second.content).toContain(tail);
		}
	});

	it("单文件超过 20MB 标为 skipped，空文档标为 skipped，含 NUL 损坏文本标为 failed", async () => {
		const oversized = Buffer.alloc(20 * 1024 * 1024 + 1, "a");
		const skippedBig = await extractDocument({
			nodeName: "huge.txt",
			extension: "txt",
			mimeType: "text/plain",
			buffer: oversized,
		});
		expect(skippedBig.status).toBe("skipped");
		if (skippedBig.status === "skipped") {
			expect(skippedBig.reason).toContain("20MB");
		}

		const skippedEmpty = await extractDocument({
			nodeName: "empty.md",
			extension: "md",
			mimeType: "text/markdown",
			buffer: Buffer.from("   \n\t\r\n  ", "utf8"),
		});
		expect(skippedEmpty.status).toBe("skipped");

		const failedBinary = await extractDocument({
			nodeName: "corrupt.txt",
			extension: "txt",
			mimeType: "text/plain",
			buffer: Buffer.from("abc\0\0\0def", "utf8"),
		});
		expect(failedBinary.status).toBe("failed");
	});
});

describe("后台文档索引、跨节点复用、止损自愈与文件空间入队集成（真实 PostgreSQL）", () => {
	let db: Database;
	let originalAiSetting: unknown | undefined;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let testRootId: string;
	let currentNow: Date;

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const existingSetting = await db
			.select()
			.from(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY))
			.limit(1);
		originalAiSetting = existingSetting[0]?.value;

		const existingConn = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existingConn[0]) {
			defaultConnection = existingConn[0];
		} else {
			const id = `conn_aitest_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const [inserted] = await db
				.insert(storageConnections)
				.values({
					id,
					name: "AI 索引测试默认连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!inserted) throw new Error("创建测试存储连接失败");
			defaultConnection = inserted;
			createdDefaultConnection = true;
		}
	});

	afterAll(async () => {
		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
		if (originalAiSetting !== undefined) {
			await db.insert(appSettings).values({
				key: AI_CONFIG_SETTING_KEY,
				value: originalAiSetting,
				updatedAt: new Date(),
			});
		}
		if (createdDefaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		currentNow = new Date("2026-12-16T10:00:00.000Z");

		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));

		testRootId = `node_airoot_${randomUUID().replace(/-/g, "")}`;
		const name = `__ai_test_${testRootId}__`;
		await db.insert(driveNodes).values({
			id: testRootId,
			parentId: null,
			parentKey: "root",
			name,
			nameNormalized: name.toLowerCase(),
			type: "folder",
			size: 0,
			createdAt: currentNow,
			updatedAt: currentNow,
		});
	});

	afterEach(async () => {
		const rows = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(eq(driveNodes.parentId, testRootId));
		const subtree = [testRootId, ...rows.map((r) => r.id)];
		// 深入清理测试根目录下的全部子孙节点
		const allIds = new Set(subtree);
		let frontier = rows.map((r) => r.id);
		while (frontier.length > 0) {
			const nextRows = await db
				.select({ id: driveNodes.id })
				.from(driveNodes)
				.where(inArray(driveNodes.parentId, frontier));
			frontier = [];
			for (const r of nextRows) {
				if (!allIds.has(r.id)) {
					allIds.add(r.id);
					frontier.push(r.id);
				}
			}
		}
		const ids = [...allIds];
		await db
			.delete(objectPlacements)
			.where(inArray(objectPlacements.nodeId, ids));
		await db.delete(driveNodes).where(inArray(driveNodes.id, ids));
	});

	async function enableAiConfig(
		model = "text-embedding-3-small",
		maxFileSizeMb = 20,
	) {
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			now: () => currentNow,
		});
		await ai.updateConfig({
			enabled: true,
			chat: {
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "sk-chat",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:11434/v1",
				apiKey: "sk-embed",
				model,
				dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timeoutMs: 30_000,
			},
			retrieval: {
				topK: 8,
				minSimilarity: 0.25,
				maxFileSizeMb,
			},
		});
	}

	it("上传自动入队、后台索引落库并在 purge 时级联删除；入队异常绝不回滚主事务", async () => {
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});

		// 未启用 AI 时上传文本文件不应入队 ai.index
		const disabledFile = await fileSpace.commitFile({
			parentId: testRootId,
			name: "disabled.md",
			source: { kind: "bytes", content: Buffer.from("# Disabled\nHello") },
		});
		expect(queue.jobs.filter((j) => j.name === "ai.index")).toHaveLength(0);
		expect(disabledFile.node).toBeTruthy();

		await enableAiConfig();
		queue.clear();

		// 1. 启用后上传 Markdown 自动入队 ai.index
		const doc = await fileSpace.commitFile({
			parentId: testRootId,
			name: "guide.md",
			source: {
				kind: "bytes",
				content: Buffer.from("# 部署指南\n使用 PostgreSQL 16 与 pgvector。"),
			},
		});
		const docNode = doc.node;
		expect(docNode).toBeTruthy();
		if (!docNode) throw new Error("expected docNode");

		expect(queue.jobs).toContainEqual({
			name: "ai.index",
			payload: { nodeId: docNode.id },
			options: undefined,
		});
		const [pendingRow] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, docNode.id));
		expect(pendingRow?.status).toBe("pending");

		// 2. 执行索引落库
		const counter = { calls: 0, inputs: [] as string[] };
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			fetch: createEmbeddingFetchMock(counter),
			now: () => currentNow,
		});
		const res = await ai.indexNode({ nodeId: docNode.id });
		expect(res.status).toBe("ready");
		expect(counter.calls).toBe(1);

		const [readyRow] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, docNode.id));
		expect(readyRow?.status).toBe("ready");
		expect(readyRow?.embeddingModel).toBe("text-embedding-3-small");
		expect(readyRow?.embeddingDimensions).toBe(AI_EMBEDDING_COLUMN_DIMENSIONS);
		expect(readyRow?.chunkCount).toBe(1);
		expect(readyRow?.contentSha256).toBeTruthy();

		const chunkRows = await db
			.select()
			.from(aiDocumentChunks)
			.where(eq(aiDocumentChunks.nodeId, docNode.id));
		expect(chunkRows).toHaveLength(1);
		expect(chunkRows[0]?.embedding).toHaveLength(
			AI_EMBEDDING_COLUMN_DIMENSIONS,
		);
		expect(chunkRows[0]?.locator).toMatchObject({
			kind: "markdown",
			headingPath: ["部署指南"],
		});

		// 3. 入队失败不回滚主事务
		queue.failNext(new Error("redis down"));
		const resilient = await fileSpace.commitFile({
			parentId: testRootId,
			name: "resilient.txt",
			source: {
				kind: "bytes",
				content: Buffer.from("persist me even if queue fails"),
			},
		});
		expect(resilient.node).toBeTruthy();
		if (!resilient.node) throw new Error("expected resilient node");
		const [persistedNode] = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, resilient.node.id));
		expect(persistedNode?.name).toBe("resilient.txt");

		// 4. 彻底删除节点应级联删除索引状态与分块
		await fileSpace.moveToTrash({ nodeIds: [docNode.id] });
		await fileSpace.purge({ nodeIds: [docNode.id] });
		expect(
			await db
				.select()
				.from(aiDocumentIndexes)
				.where(eq(aiDocumentIndexes.nodeId, docNode.id)),
		).toHaveLength(0);
		expect(
			await db
				.select()
				.from(aiDocumentChunks)
				.where(eq(aiDocumentChunks.nodeId, docNode.id)),
		).toHaveLength(0);
	});

	it("复制与同内容覆盖写实现零模型调用跨节点复用，旧覆盖节点随软删退出有效范围", async () => {
		await enableAiConfig();
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});
		const counter = { calls: 0, inputs: [] as string[] };
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			fetch: createEmbeddingFetchMock(counter),
			now: () => currentNow,
		});

		const content = Buffer.from("# 复用测试\n这是完全一致的文档正文。");
		const orig = await fileSpace.commitFile({
			parentId: testRootId,
			name: "manual.md",
			source: { kind: "bytes", content },
		});
		const origNode = orig.node;
		if (!origNode) throw new Error("expected origNode");
		await ai.indexNode({ nodeId: origNode.id });
		expect(counter.calls).toBe(1);

		// 1. 复制文件自动入队并零调用复用分块与向量
		queue.clear();
		const copyRes = await fileSpace.copy({
			nodeIds: [origNode.id],
			targetParentId: testRootId,
		});
		const copiedNode = copyRes.copied[0];
		if (!copiedNode) throw new Error("expected copiedNode");
		expect(
			queue.jobs.some(
				(j) => j.name === "ai.index" && j.payload.nodeId === copiedNode.id,
			),
		).toBe(true);

		const copyIdxRes = await ai.indexNode({ nodeId: copiedNode.id });
		expect(copyIdxRes.status).toBe("ready");
		if (copyIdxRes.status !== "ready") throw new Error("expected ready");
		expect(copyIdxRes.reused).toBe(true);
		expect(counter.calls).toBe(1); // 零新增模型调用！

		const copiedChunks = await db
			.select()
			.from(aiDocumentChunks)
			.where(eq(aiDocumentChunks.nodeId, copiedNode.id));
		expect(copiedChunks).toHaveLength(1);
		expect(copiedChunks[0]?.content).toContain("这是完全一致的文档正文");

		// 2. 同内容覆盖写入：旧节点软删退出检索，新节点零调用复用
		queue.clear();
		const overwriteRes = await fileSpace.commitFile({
			parentId: testRootId,
			name: "manual.md",
			conflict: "overwrite",
			source: { kind: "bytes", content },
		});
		const newNode = overwriteRes.node;
		if (!newNode) throw new Error("expected newNode");
		expect(overwriteRes.overwrittenNodeIds).toEqual([origNode.id]);
		expect(
			queue.jobs.some(
				(j) => j.name === "ai.index" && j.payload.nodeId === newNode.id,
			),
		).toBe(true);

		// 清理 copiedNode 以确保只从软删的 origNode 复用
		await fileSpace.moveToTrash({ nodeIds: [copiedNode.id] });
		await fileSpace.purge({ nodeIds: [copiedNode.id] });

		const overwriteIdxRes = await ai.indexNode({ nodeId: newNode.id });
		expect(overwriteIdxRes.status).toBe("ready");
		if (overwriteIdxRes.status !== "ready") throw new Error("expected ready");
		expect(overwriteIdxRes.reused).toBe(true);
		expect(counter.calls).toBe(1); // 仍然零新增模型调用！

		const status = await ai.getIndexStatus({
			nodeIds: [origNode.id, newNode.id],
		});
		expect(status.summary.ready).toBeGreaterThanOrEqual(1);
		expect(status.items[origNode.id]).toBeUndefined(); // 已软删退出活跃范围
		expect(status.items[newNode.id]?.status).toBe("ready");
	});

	it("关闭 AI 或节点移入回收站后，后台执行前自动止损退出不调用模型接口", async () => {
		await enableAiConfig();
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});
		const counter = { calls: 0, inputs: [] as string[] };
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			fetch: createEmbeddingFetchMock(counter),
			now: () => currentNow,
		});

		const f1 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "stop1.txt",
			source: { kind: "bytes", content: Buffer.from("stop on trash") },
		});
		const f2 = await fileSpace.commitFile({
			parentId: testRootId,
			name: "stop2.txt",
			source: { kind: "bytes", content: Buffer.from("stop on disable") },
		});
		if (!f1.node || !f2.node) throw new Error("expected nodes");

		// 移入回收站后止损
		await fileSpace.moveToTrash({ nodeIds: [f1.node.id] });
		const trashedRes = await ai.indexNode({ nodeId: f1.node.id });
		expect(trashedRes.status).toBe("aborted");
		expect(counter.calls).toBe(0);

		// 关停 AI 后止损
		await ai.updateConfig({
			enabled: false,
			chat: {
				baseUrl: "http://127.0.0.1:11434/v1",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:11434/v1",
				model: "text-embedding-3-small",
				dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timeoutMs: 30_000,
			},
			retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
		});
		const disabledRes = await ai.indexNode({ nodeId: f2.node.id });
		expect(disabledRes.status).toBe("aborted");
		expect(counter.calls).toBe(0);
	});

	it("从回收站恢复时已有有效当前模型索引不重复入队，缺少或模型已更换时自动补入队列", async () => {
		await enableAiConfig("embed-v1");
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});
		const counter = { calls: 0, inputs: [] as string[] };
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			fetch: createEmbeddingFetchMock(counter),
			now: () => currentNow,
		});

		const readyDoc = await fileSpace.commitFile({
			parentId: testRootId,
			name: "ready-doc.txt",
			source: { kind: "bytes", content: Buffer.from("already indexed") },
		});
		const unindexedDoc = await fileSpace.commitFile({
			parentId: testRootId,
			name: "unindexed-doc.txt",
			source: { kind: "bytes", content: Buffer.from("never indexed") },
		});
		if (!readyDoc.node || !unindexedDoc.node) throw new Error("expected nodes");

		await ai.indexNode({ nodeId: readyDoc.node.id });
		await fileSpace.moveToTrash({
			nodeIds: [readyDoc.node.id, unindexedDoc.node.id],
		});

		// 同一模型下恢复：readyDoc 不应重复入队，unindexedDoc 应补入队列
		queue.clear();
		await fileSpace.restoreFromTrash({
			nodeIds: [readyDoc.node.id, unindexedDoc.node.id],
		});
		expect(
			queue.jobs.some(
				(j) => j.name === "ai.index" && j.payload.nodeId === readyDoc.node?.id,
			),
		).toBe(false);
		expect(
			queue.jobs.some(
				(j) =>
					j.name === "ai.index" && j.payload.nodeId === unindexedDoc.node?.id,
			),
		).toBe(true);

		// 更换同维度模型后，再次软删并恢复 readyDoc：此时缺少新模型索引，必须自动补入队列
		await fileSpace.moveToTrash({ nodeIds: [readyDoc.node.id] });
		await enableAiConfig("embed-v2");
		queue.clear();
		await fileSpace.restoreFromTrash({ nodeIds: [readyDoc.node.id] });
		expect(
			queue.jobs.some(
				(j) => j.name === "ai.index" && j.payload.nodeId === readyDoc.node?.id,
			),
		).toBe(true);
	});

	it("向量密钥失效时仍可查状态，手动触发、重建和超时回收均不入队，Worker 不读取正文", async () => {
		const { node } = await createFileSpace({ db, storage, queue }).commitFile({
			parentId: testRootId,
			name: "invalid-key.txt",
			source: { kind: "bytes", content: Buffer.from("no embedding") },
		});
		if (!node) throw new Error("未创建测试文件");
		await enableAiConfig("embed-only");
		const nodeId = node.id;
		await db.insert(aiDocumentIndexes).values({
			nodeId,
			status: "indexing",
			updatedAt: new Date(currentNow.getTime() - 11 * 60_000),
		});
		const ai = createAiModule({
			db,
			encryptionKey: "changed-key",
			queue,
			now: () => currentNow,
		});
		const error = {
			code: AI_ERROR_CODES.AI_NOT_CONFIGURED,
			message: expect.stringContaining("向量化模型"),
		};
		await expect(ai.triggerNodeIndex({ nodeId })).rejects.toMatchObject(error);
		await expect(ai.rebuildWorkspace()).rejects.toMatchObject(error);
		expect(await ai.recoverStaleIndexing({ nodeId })).toEqual({
			recoveredNodeIds: [nodeId],
		});
		expect(await ai.indexNode({ nodeId })).toMatchObject({ status: "aborted" });
		expect(await ai.getIndexStatus({ nodeIds: [nodeId] })).toMatchObject({
			summary: { embeddingModel: "embed-only" },
			items: { [nodeId]: { status: "failed" } },
		});
		expect(queue.jobs).toEqual([]);
	});

	it("超过 10 分钟未更新的 indexing 记录由时钟端口判定并回收为可重试 pending 状态", async () => {
		await enableAiConfig();
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});
		const staleDoc = await fileSpace.commitFile({
			parentId: testRootId,
			name: "stale.txt",
			source: { kind: "bytes", content: Buffer.from("stale indexing") },
		});
		const freshDoc = await fileSpace.commitFile({
			parentId: testRootId,
			name: "fresh.txt",
			source: { kind: "bytes", content: Buffer.from("fresh indexing") },
		});
		if (!staleDoc.node || !freshDoc.node) throw new Error("expected nodes");

		await db
			.update(aiDocumentIndexes)
			.set({
				status: "indexing",
				updatedAt: new Date("2026-12-16T09:49:00.000Z"), // 11 分钟前
			})
			.where(eq(aiDocumentIndexes.nodeId, staleDoc.node.id));
		await db
			.update(aiDocumentIndexes)
			.set({
				status: "indexing",
				updatedAt: new Date("2026-12-16T09:58:00.000Z"), // 2 分钟前
			})
			.where(eq(aiDocumentIndexes.nodeId, freshDoc.node.id));

		queue.clear();
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			now: () => currentNow,
		});
		const recovered = await ai.recoverStaleIndexing({
			nodeId: staleDoc.node.id,
		});
		expect(recovered.recoveredNodeIds).toEqual([staleDoc.node.id]);
		expect(await ai.recoverStaleIndexing({ nodeId: freshDoc.node.id })).toEqual(
			{
				recoveredNodeIds: [],
			},
		);

		const [staleAfter] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, staleDoc.node.id));
		const [freshAfter] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, freshDoc.node.id));
		expect(staleAfter?.status).toBe("pending");
		expect(freshAfter?.status).toBe("indexing");
		expect(queue.jobs).toContainEqual({
			name: "ai.index",
			payload: { nodeId: staleDoc.node.id },
			options: undefined,
		});
	});

	it("Worker 分发 ai.index 与启动回收函数可正常执行且业务失败不抛出重试风暴", async () => {
		await enableAiConfig("text-embedding-3-small", 1);
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});

		const bigNodeRes = await fileSpace.commitFile({
			parentId: testRootId,
			name: "too-big.txt",
			source: {
				kind: "bytes",
				content: Buffer.alloc(1024 * 1024 + 5, "x"),
			},
		});
		const corruptNodeRes = await fileSpace.commitFile({
			parentId: testRootId,
			name: "corrupt.txt",
			source: {
				kind: "bytes",
				content: Buffer.from("hello\0corrupt", "utf8"),
			},
		});
		if (!bigNodeRes.node || !corruptNodeRes.node) {
			throw new Error("expected nodes");
		}

		const fakeServices = {
			env: {
				BETTER_AUTH_SECRET: "secret",
				STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
				NODE_ENV: "test",
			},
			db,
			storage,
			queue,
			redis: null,
			mailer: {
				send: async () => undefined,
				verify: async () => ({ ok: true, message: "ok" }),
			},
		} as unknown as Parameters<typeof handleWorkerJob>[0];

		// Worker 处理超限与损坏文件均应正常返回（不抛给 BullMQ 重试）
		await handleWorkerJob(fakeServices, {
			name: "ai.index",
			data: { nodeId: bigNodeRes.node.id },
		});
		await handleWorkerJob(fakeServices, {
			name: "ai.index",
			data: { nodeId: corruptNodeRes.node.id },
		});

		const [bigIdx] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, bigNodeRes.node.id));
		const [corruptIdx] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, corruptNodeRes.node.id));
		expect(bigIdx?.status).toBe("skipped");
		expect(bigIdx?.error).toContain("1MB");
		expect(corruptIdx?.status).toBe("failed");

		expect(typeof recoverStaleAiIndexes).toBe("function");
	});

	it("瞬态上游错误（503）标为 failed 并抛出供队列重试；业务/鉴权错误（401）标为 failed 后正常返回不重试", async () => {
		await enableAiConfig();
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});
		const fTransient = await fileSpace.commitFile({
			parentId: testRootId,
			name: "transient.txt",
			source: { kind: "bytes", content: Buffer.from("transient test") },
		});
		const fAuthErr = await fileSpace.commitFile({
			parentId: testRootId,
			name: "autherr.txt",
			source: { kind: "bytes", content: Buffer.from("auth err test") },
		});
		if (!fTransient.node || !fAuthErr.node) throw new Error("expected nodes");

		const ai503 = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			fetch: async () =>
				new Response(JSON.stringify({ error: { message: "upstream 503" } }), {
					status: 503,
					headers: { "Content-Type": "application/json" },
				}),
			sleep: async () => undefined,
			now: () => currentNow,
		});

		await expect(
			ai503.indexNode({ nodeId: fTransient.node.id }),
		).rejects.toSatisfy(
			(err: unknown) =>
				isAiError(err) && err.code === AI_ERROR_CODES.AI_UPSTREAM_ERROR,
		);
		const [idx503] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, fTransient.node.id));
		expect(idx503?.status).toBe("failed");

		const ai401 = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue,
			fetch: async () =>
				new Response(JSON.stringify({ error: { message: "bad key 401" } }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				}),
			sleep: async () => undefined,
			now: () => currentNow,
		});

		const res401 = await ai401.indexNode({ nodeId: fAuthErr.node.id });
		expect(res401.status).toBe("failed");
		const [idx401] = await db
			.select()
			.from(aiDocumentIndexes)
			.where(eq(aiDocumentIndexes.nodeId, fAuthErr.node.id));
		expect(idx401?.status).toBe("failed");
		expect(idx401?.error).toContain("401");
	});

	// 全空间重建会覆盖已有索引的状态。让两种重建用例的写入随事务一起回滚。
	async function withRebuildRollback(
		run: (database: Database) => Promise<void>,
	) {
		const rollback = new Error("回滚测试重建");
		try {
			await db.transaction(async (tx) => {
				await run(tx as unknown as Database);
				throw rollback;
			});
		} catch (error) {
			if (error !== rollback) throw error;
		}
	}

	it("控制面索引状态查询、单文件重试与全空间/强制重建权限分层及换模型重建标识", async () => {
		const founderId = `usr_aiidx_founder_${randomUUID().slice(0, 8)}`;
		const adminId = `usr_aiidx_admin_${randomUUID().slice(0, 8)}`;
		const createdRequestIds: string[] = [];

		await db.insert(user).values([
			{
				id: founderId,
				name: "创始人测试",
				email: `${founderId}@example.com`,
				emailVerified: true,
				username: founderId,
				displayUsername: founderId,
				role: "founder",
				mustChangePassword: false,
				disabled: false,
				createdAt: currentNow,
				updatedAt: currentNow,
			},
			{
				id: adminId,
				name: "普通管理员测试",
				email: `${adminId}@example.com`,
				emailVerified: true,
				username: adminId,
				displayUsername: adminId,
				role: "admin",
				mustChangePassword: false,
				disabled: false,
				createdAt: currentNow,
				updatedAt: currentNow,
			},
		]);

		function buildContext(role: "founder" | "admin" | null): Context {
			const requestId = `req_aiidx_${randomUUID().slice(0, 8)}`;
			createdRequestIds.push(requestId);
			const id = role === "founder" ? founderId : adminId;
			const apiUser: ApiUser | null = role
				? {
						id,
						name: role === "founder" ? "创始人测试" : "普通管理员测试",
						email: `${id}@example.com`,
						emailVerified: true,
						username: id,
						displayUsername: id,
						role,
						mustChangePassword: false,
						disabled: false,
						createdAt: currentNow.toISOString(),
						updatedAt: currentNow.toISOString(),
					}
				: null;

			return {
				db,
				auth: {} as never,
				session: apiUser
					? ({
							user: {
								id: apiUser.id,
								email: apiUser.email,
								name: apiUser.name,
							},
							session: { id: `sess_${id}`, userId: id },
						} as never)
					: null,
				user: apiUser,
				requestHeaders: new Headers(),
				requestSecure: false,
				setCookie: () => undefined,
				ip: "127.0.0.1",
				requestId,
				env: {
					BETTER_AUTH_SECRET: "test-secret",
					STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
					NODE_ENV: "test",
				},
				storage,
				queue,
				mailer: {
					send: async () => undefined,
					verify: async () => ({ ok: true, message: "ok" }),
				},
				redis: null,
				now: () => currentNow,
			};
		}

		try {
			await enableAiConfig("embed-v1");
			const fileSpace = createFileSpace({
				db,
				storage,
				queue,
				now: () => currentNow,
			});

			// 保留一条无关的已就绪索引，防止状态断言重新依赖空库。
			const other = await fileSpace.commitFile({
				parentId: testRootId,
				name: "other.md",
				source: { kind: "bytes", content: Buffer.from("# Other") },
			});
			const readyRes = await fileSpace.commitFile({
				parentId: testRootId,
				name: "ready.md",
				source: { kind: "bytes", content: Buffer.from("# Ready\nContent") },
			});
			const failedRes = await fileSpace.commitFile({
				parentId: testRootId,
				name: "failed.txt",
				source: { kind: "bytes", content: Buffer.from("retry me") },
			});
			if (!other.node || !readyRes.node || !failedRes.node)
				throw new Error("expected nodes");

			const counter = { calls: 0, inputs: [] as string[] };
			const ai = createAiModule({
				db,
				encryptionKey: TEST_ENCRYPTION_KEY,
				storage,
				queue,
				fetch: createEmbeddingFetchMock(counter),
				now: () => currentNow,
			});
			await ai.indexNode({ nodeId: other.node.id });
			await ai.indexNode({ nodeId: readyRes.node.id });
			await db
				.update(aiDocumentIndexes)
				.set({ status: "failed", error: "临时网络故障" })
				.where(eq(aiDocumentIndexes.nodeId, failedRes.node.id));

			const anonCtx = buildContext(null);
			await expect(
				call(aiRouter.getIndexStatus, undefined, { context: anonCtx }),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });

			// 普通管理员可查状态、可对单文件触发/重试，但全空间或强制重建均被 403 拒绝
			const adminCtx = buildContext("admin");
			const nodeIds = [readyRes.node.id, failedRes.node.id];
			const adminStatus = await call(
				aiRouter.getIndexStatus,
				{ nodeIds },
				{ context: adminCtx },
			);
			expect(adminStatus.summary.ready).toBe(1);
			expect(adminStatus.summary.failed).toBe(1);
			expect(adminStatus.items[readyRes.node.id]?.status).toBe("ready");
			expect(adminStatus.items[failedRes.node.id]?.status).toBe("failed");

			queue.clear();
			const singleRetry = await call(
				aiRouter.indexNode,
				{ nodeId: failedRes.node.id },
				{ context: adminCtx },
			);
			expect(singleRetry).toEqual({
				nodeId: failedRes.node.id,
				status: "pending",
				enqueued: true,
			});
			expect(queue.jobs).toContainEqual({
				name: "ai.index",
				payload: { nodeId: failedRes.node.id },
				options: undefined,
			});

			for (const blocked of [
				() =>
					call(
						aiRouter.rebuildWorkspace,
						{ force: false },
						{ context: adminCtx },
					),
				() =>
					call(
						aiRouter.rebuildWorkspace,
						{ force: true },
						{ context: adminCtx },
					),
				() =>
					call(
						aiRouter.indexNode,
						{ nodeId: readyRes.node?.id ?? "", force: true },
						{ context: adminCtx },
					),
			]) {
				try {
					await blocked();
					expect.unreachable("普通管理员不得触发全空间或强制重建");
				} catch (err) {
					expect(err).toBeInstanceOf(ORPCError);
					expect((err as ORPCError<string, unknown>).code).toBe("FORBIDDEN");
				}
			}

			// 创始人更换同维度新模型 -> 立即暴露 needsRebuild 与 staleModel 计数
			const founderCtx = buildContext("founder");
			const updateRes = await call(
				aiRouter.updateConfig,
				{
					enabled: true,
					chat: {
						baseUrl: "http://127.0.0.1:11434/v1",
						model: "deepseek-chat",
						timeoutMs: 30_000,
					},
					embedding: {
						baseUrl: "http://127.0.0.1:11434/v1",
						model: "embed-v2",
						dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
						timeoutMs: 30_000,
					},
					retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
				},
				{ context: founderCtx },
			);
			expect(updateRes.embeddingModelChanged).toBe(true);
			expect(updateRes.needsRebuild).toBe(true);

			const staleStatus = await call(
				aiRouter.getIndexStatus,
				{ nodeIds },
				{
					context: founderCtx,
				},
			);
			expect(staleStatus.summary.ready).toBe(0);
			expect(staleStatus.summary.staleModel).toBe(1);
			expect(staleStatus.summary.needsRebuild).toBe(true);
			expect(staleStatus.items[readyRes.node.id]?.currentModelMatched).toBe(
				false,
			);
			const { summary: workspace } = await call(
				aiRouter.getIndexStatus,
				undefined,
				{ context: founderCtx },
			);

			const readyNodeId = readyRes.node.id;
			await withRebuildRollback(async (database) => {
				const rebuildCtx = { ...founderCtx, db: database };
				// 创始人触发全空间重建与强制重建
				queue.clear();
				const rebuildRes = await call(
					aiRouter.rebuildWorkspace,
					{ force: false },
					{ context: rebuildCtx },
				);
				expect(rebuildRes.queuedCount).toBe(
					workspace.totalEligibleFiles -
						rebuildRes.skippedAlreadyReadyCount -
						rebuildRes.skippedInProgressCount,
				);
				expect(
					queue.jobs.some(
						(j) =>
							j.name === "ai.index" && j.payload.nodeId === readyRes.node?.id,
					),
				).toBe(true);
				expect(
					queue.jobs.some(
						(j) =>
							j.name === "ai.index" && j.payload.nodeId === failedRes.node?.id,
					),
				).toBe(true);

				// 先将 readyRes 索引为新模型，验证增量全空间重建跳过已就绪项，强制重建全量入队
				const indexer = createAiModule({
					db: database,
					encryptionKey: TEST_ENCRYPTION_KEY,
					storage,
					queue,
					fetch: createEmbeddingFetchMock(counter),
					now: () => currentNow,
				});
				await indexer.indexNode({ nodeId: readyNodeId });
				queue.clear();
				const incrementalRes = await call(
					aiRouter.rebuildWorkspace,
					{ force: false },
					{ context: rebuildCtx },
				);
				expect(incrementalRes.skippedAlreadyReadyCount).toBeGreaterThanOrEqual(
					1,
				);
				expect(incrementalRes.queuedCount).toBe(
					workspace.totalEligibleFiles -
						incrementalRes.skippedAlreadyReadyCount -
						incrementalRes.skippedInProgressCount,
				);
				expect(
					queue.jobs.some((j) => j.payload.nodeId === readyRes.node?.id),
				).toBe(false);
				expect(
					queue.jobs.some((j) => j.payload.nodeId === failedRes.node?.id),
				).toBe(true);

				queue.clear();
				const forceRes = await call(
					aiRouter.rebuildWorkspace,
					{ force: true },
					{ context: rebuildCtx },
				);
				expect(forceRes.queuedCount).toBe(workspace.totalEligibleFiles);
				expect(
					queue.jobs.some(
						(j) =>
							j.name === "ai.reindex" &&
							j.payload.nodeId === readyRes.node?.id &&
							j.payload.force === true,
					),
				).toBe(true);
				expect(
					queue.jobs.every(
						(j) => j.name === "ai.reindex" && j.payload.force === true,
					),
				).toBe(true);
			});
		} finally {
			for (const reqId of createdRequestIds) {
				await db.delete(auditLogs).where(eq(auditLogs.requestId, reqId));
			}
			await db.delete(user).where(inArray(user.id, [founderId, adminId]));
		}
	});

	it("队列入队失败时，手动单文件索引与全空间重建如实返回 enqueued: false / queuedCount: 0", async () => {
		await enableAiConfig("embed-v1");
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});
		const doc = await fileSpace.commitFile({
			parentId: testRootId,
			name: "queue-fail.txt",
			source: { kind: "bytes", content: Buffer.from("queue unavailable test") },
		});
		if (!doc.node) throw new Error("expected node");

		const failingQueue = {
			async enqueue() {
				throw new Error("Redis connection refused");
			},
			async health() {
				return false;
			},
		};
		const nodeId = doc.node.id;
		await withRebuildRollback(async (database) => {
			const aiWithFailingQueue = createAiModule({
				db: database,
				encryptionKey: TEST_ENCRYPTION_KEY,
				storage,
				queue: failingQueue,
				now: () => currentNow,
			});

			const singleRes = await aiWithFailingQueue.triggerNodeIndex({
				nodeId,
				force: true,
			});
			expect(singleRes).toEqual({
				nodeId,
				status: "failed",
				enqueued: false,
			});

			const rebuildRes = await aiWithFailingQueue.rebuildWorkspace({
				force: true,
			});
			expect(rebuildRes.totalEligible).toBeGreaterThanOrEqual(1);
			expect(rebuildRes.queuedCount).toBe(0);
			expect(rebuildRes.failedCount).toBeGreaterThan(0);
		});
	});
});
