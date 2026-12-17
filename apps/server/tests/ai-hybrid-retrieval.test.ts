import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
	AI_CONFIG_SETTING_KEY,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	createAiModule,
	type FetchLike,
} from "@cloudstorage/api/ai";
import {
	aiDocumentIndexes,
	appSettings,
	createDb,
	type Database,
	driveNodes,
	eq,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
} from "@cloudstorage/db";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const TEST_ENCRYPTION_KEY = "test-ai-retrieval-encryption-key-32!";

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
	throw new Error("未配置 DATABASE_URL，无法运行混合检索集成测试");
}

function makeSparseVector(weights: Record<number, number>): number[] {
	const vec = Array.from({ length: AI_EMBEDDING_COLUMN_DIMENSIONS }, () => 0);
	let normSq = 0;
	for (const [idxStr, val] of Object.entries(weights)) {
		const idx = Number(idxStr);
		vec[idx] = val;
		normSq += val * val;
	}
	const norm = Math.sqrt(normSq);
	if (norm > 0) {
		for (const idxStr of Object.keys(weights)) {
			const idx = Number(idxStr);
			vec[idx] = (vec[idx] ?? 0) / norm;
		}
	}
	return vec;
}

describe("两级门控混合检索（真实 PostgreSQL + halfvec + Intl.Segmenter）", () => {
	let db: Database;
	let storage: MemoryStorageService;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let originalAiSetting: unknown | undefined;
	let rootFolderId: string;
	const createdNodeIds: string[] = [];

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
			const now = new Date();
			const [inserted] = await db
				.insert(storageConnections)
				.values({
					id: `conn_air_${randomUUID().replace(/-/g, "")}`,
					name: "AI 检索测试存储",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!inserted) throw new Error("创建测试默认存储连接失败");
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
		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));

		rootFolderId = `fld_air_root_${randomUUID().replace(/-/g, "")}`;
		createdNodeIds.push(rootFolderId);
		const now = new Date();
		await db.insert(driveNodes).values({
			id: rootFolderId,
			parentId: null,
			parentKey: "root",
			name: `ai-retrieval-${rootFolderId}`,
			nameNormalized: `ai-retrieval-${rootFolderId}`.toLowerCase(),
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
	});

	afterEach(async () => {
		for (const nodeId of createdNodeIds.splice(0).reverse()) {
			await db
				.delete(driveNodes)
				.where(eq(driveNodes.id, nodeId))
				.catch(() => undefined);
		}
	});

	async function createFolder(name: string, parentId = rootFolderId) {
		const id = `fld_air_${randomUUID().replace(/-/g, "")}`;
		createdNodeIds.push(id);
		const now = new Date();
		await db.insert(driveNodes).values({
			id,
			parentId,
			parentKey: parentId,
			name,
			nameNormalized: name.toLowerCase(),
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
		return id;
	}

	async function createAndIndexFile(
		ai: ReturnType<typeof createAiModule>,
		options: {
			name: string;
			content: string;
			parentId?: string;
			deletedAt?: Date | null;
		},
	) {
		const nodeId = `fil_air_${randomUUID().replace(/-/g, "")}`;
		createdNodeIds.push(nodeId);
		const buf = Buffer.from(options.content, "utf8");
		const key = `test-ai-retrieval/${nodeId}/${options.name}`;
		await storage.adapterFor(defaultConnection).putObject(key, buf, {
			contentType: "text/plain",
			contentLength: buf.length,
		});

		const parentId = options.parentId ?? rootFolderId;
		const now = new Date();
		const ext = options.name.includes(".")
			? (options.name.split(".").pop() ?? null)
			: null;
		await db.insert(driveNodes).values({
			id: nodeId,
			parentId,
			parentKey: parentId,
			name: options.name,
			nameNormalized: options.name.toLowerCase(),
			type: "file",
			size: buf.length,
			mimeType: ext === "md" ? "text/markdown" : "text/plain",
			extension: ext,
			deletedAt: null,
			createdAt: now,
			updatedAt: now,
		});
		await db.insert(objectPlacements).values({
			id: `plc_air_${randomUUID().replace(/-/g, "")}`,
			nodeId,
			connectionId: defaultConnection.id,
			objectKey: key,
			size: buf.length,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});

		const res = await ai.indexNode({ nodeId, force: true });
		expect(res.status).toBe("ready");

		if (options.deletedAt) {
			await db
				.update(driveNodes)
				.set({ deletedAt: options.deletedAt })
				.where(eq(driveNodes.id, nodeId));
		}

		return nodeId;
	}

	function createControlledAi(vectorResolver: (text: string) => number[]) {
		const mockFetch: FetchLike = async (input, init) => {
			const url = String(input);
			if (url.endsWith("/embeddings")) {
				const body = JSON.parse(String(init?.body ?? "{}")) as {
					input?: string | string[];
				};
				const inputs = Array.isArray(body.input)
					? body.input
					: [String(body.input ?? "")];
				return new Response(
					JSON.stringify({
						model: "bge-m3",
						data: inputs.map((text, index) => ({
							index,
							embedding: vectorResolver(text),
						})),
						usage: { prompt_tokens: 8, total_tokens: 8 },
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}
			throw new Error(`unexpected fetch call: ${url}`);
		};

		return createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			queue: createMemoryQueuePort(),
			fetch: mockFetch,
			now: () => new Date("2026-12-16T08:00:00.000Z"),
		});
	}

	async function configureAi(
		ai: ReturnType<typeof createAiModule>,
		opts?: {
			embeddingModel?: string;
			minSimilarity?: number;
			topK?: number;
		},
	) {
		await ai.updateConfig({
			enabled: true,
			chat: {
				baseUrl: "http://127.0.0.1:18080/v1",
				apiKey: "sk-chat",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl: "http://127.0.0.1:18080/v1",
				apiKey: "sk-embed",
				model: opts?.embeddingModel ?? "bge-m3",
				dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timeoutMs: 30_000,
			},
			retrieval: {
				topK: opts?.topK ?? 8,
				minSimilarity: opts?.minSimilarity ?? 0.7,
				maxFileSizeMb: 20,
			},
		});
	}

	it("两级门控独立过滤：余弦阈值仅用于第一级向量路，绝不套用于 RRF 分数，且两路均空时短路", async () => {
		const ai = createControlledAi((text) => {
			if (text.includes("仅向量命中"))
				return makeSparseVector({ 0: 0.9, 1: 0.43589 }); // sim = 0.9 against query [1, 0, ...]
			if (text.includes("双路同时命中"))
				return makeSparseVector({ 0: 0.85, 2: 0.52678 }); // sim = 0.85
			if (text.includes("仅关键词命中")) return makeSparseVector({ 3: 1 }); // sim = 0.0 < 0.7
			if (text.includes("都不命中")) return makeSparseVector({ 4: 1 }); // sim = 0.0
			if (text.includes("查询语义")) return makeSparseVector({ 0: 1 });
			return makeSparseVector({ 5: 1 });
		});
		await configureAi(ai, { minSimilarity: 0.7, topK: 5 });

		const vecOnlyId = await createAndIndexFile(ai, {
			name: "alpha.txt",
			content: "仅向量命中的同义内容描述。",
		});
		const bothId = await createAndIndexFile(ai, {
			name: "beta.txt",
			content: "双路同时命中：包含部署方案关键字。",
		});
		const kwOnlyId = await createAndIndexFile(ai, {
			name: "gamma.txt",
			content: "仅关键词命中：包含部署方案关键字。",
		});
		const noneId = await createAndIndexFile(ai, {
			name: "delta.txt",
			content: "都不命中的无关文档内容。",
		});

		const result = await ai.retrieve({
			query: "查询语义 部署方案",
			scope: { scopeType: "folder", scopeNodeId: rootFolderId },
		});

		expect(result.shortCircuited).toBe(false);
		expect(result.vectorCandidateCount).toBe(2);
		expect(result.keywordCandidateCount).toBe(2);
		// RRF 最高分仅约 1/61 + 1/61 ≈ 0.0328，远小于 minSimilarity=0.70，必须正常返回不得被误过滤
		expect(result.hits.length).toBe(3);
		expect(result.hits[0]?.nodeId).toBe(bothId);
		expect(result.hits[0]?.score).toBeLessThan(0.1);
		const hitIds = result.hits.map((h) => h.nodeId);
		expect(hitIds).toContain(vecOnlyId);
		expect(hitIds).toContain(kwOnlyId);
		expect(hitIds).not.toContain(noneId);

		// 两路均空时必须零对话调用短路返回
		const emptyResult = await ai.retrieve({
			query: "火星殖民发射计划",
			scope: { scopeType: "folder", scopeNodeId: rootFolderId },
		});
		expect(emptyResult.shortCircuited).toBe(true);
		expect(emptyResult.hits).toHaveLength(0);
		expect(emptyResult.vectorCandidateCount).toBe(0);
		expect(emptyResult.keywordCandidateCount).toBe(0);
	});

	it("中文分词与展示名高权重：展示名命中优先于正文命中，支持混合中英文拆词", async () => {
		const ai = createControlledAi(() => makeSparseVector({ 9: 1 }));
		await configureAi(ai, { minSimilarity: 0.99, topK: 5 });

		// query 向量设为 [0, ..., 1 at index 10] 使向量路全部不达标，纯粹测试关键词路
		const aiQuery = createControlledAi((text) => {
			if (text.includes("查询")) return makeSparseVector({ 10: 1 });
			return makeSparseVector({ 9: 1 });
		});

		const bodyMatchId = await createAndIndexFile(ai, {
			name: "普通笔记.txt",
			content: "正文里提到了容器部署规范说明。",
		});
		const nameMatchId = await createAndIndexFile(ai, {
			name: "容器部署规范.md",
			content: "第一章节概述。",
		});

		const res = await aiQuery.retrieve({
			query: "查询容器部署规范文档在哪里",
			scope: { scopeType: "folder", scopeNodeId: rootFolderId },
		});

		expect(res.shortCircuited).toBe(false);
		expect(res.vectorCandidateCount).toBe(0);
		expect(res.keywordCandidateCount).toBe(2);
		expect(res.hits.map((h) => h.nodeId)).toEqual([nameMatchId, bodyMatchId]);
		expect(res.hits[0]?.keywordScore ?? 0).toBeGreaterThan(
			res.hits[1]?.keywordScore ?? 0,
		);
	});

	it("严格遵循检索作用域（全空间 / 递归文件夹子树 / 单文件）、回收站隔离与换模型防混检", async () => {
		const ai = createControlledAi(() => makeSparseVector({ 0: 1 }));
		await configureAi(ai, { embeddingModel: "bge-m3", minSimilarity: 0.5 });

		const subFolderA = await createFolder("project-a");
		const nestedFolderA = await createFolder("nested", subFolderA);
		const subFolderB = await createFolder("project-b");

		const nestedFileId = await createAndIndexFile(ai, {
			name: "plan.md",
			parentId: nestedFolderA,
			content: "这是项目A深层子目录的架构文档。",
		});
		const siblingFileId = await createAndIndexFile(ai, {
			name: "other.md",
			parentId: subFolderB,
			content: "这是项目B的架构文档。",
		});
		const trashedFileId = await createAndIndexFile(ai, {
			name: "trashed.md",
			parentId: subFolderA,
			content: "这是回收站里的架构文档。",
			deletedAt: new Date("2026-12-16T09:00:00.000Z"),
		});
		const pendingFileId = await createAndIndexFile(ai, {
			name: "pending.md",
			parentId: subFolderA,
			content: "这是未就绪状态的架构文档。",
		});
		await db
			.update(aiDocumentIndexes)
			.set({ status: "pending" })
			.where(eq(aiDocumentIndexes.nodeId, pendingFileId));

		// 1. 文件夹作用域（递归 CTE）：只命中 subFolderA 下未删除且 ready 的深层文件
		const folderRes = await ai.retrieve({
			query: "架构文档",
			scope: { scopeType: "folder", scopeNodeId: subFolderA },
		});
		expect(folderRes.hits.map((h) => h.nodeId)).toEqual([nestedFileId]);
		expect(folderRes.hits.map((h) => h.nodeId)).not.toContain(trashedFileId);
		expect(folderRes.hits.map((h) => h.nodeId)).not.toContain(pendingFileId);
		expect(folderRes.hits.map((h) => h.nodeId)).not.toContain(siblingFileId);

		// 2. 单文件作用域：只命中指定文件
		const fileRes = await ai.retrieve({
			query: "架构文档",
			scope: { scopeType: "file", scopeNodeId: siblingFileId },
		});
		expect(fileRes.hits.map((h) => h.nodeId)).toEqual([siblingFileId]);

		// 3. 全空间作用域：包含 project-a 和 project-b，仍排除回收站与非 ready 文件
		const workspaceRes = await ai.retrieve({
			query: "架构文档",
			scope: { scopeType: "workspace" },
		});
		const wsNodeIds = workspaceRes.hits.map((h) => h.nodeId);
		expect(wsNodeIds).toContain(nestedFileId);
		expect(wsNodeIds).toContain(siblingFileId);
		expect(wsNodeIds).not.toContain(trashedFileId);
		expect(wsNodeIds).not.toContain(pendingFileId);

		// 4. 切换同维度新向量模型后立即防混检：旧模型索引必须被排除
		await configureAi(ai, {
			embeddingModel: "text-embedding-v3",
			minSimilarity: 0.5,
		});
		const afterSwitchRes = await ai.retrieve({
			query: "架构文档",
			scope: { scopeType: "folder", scopeNodeId: rootFolderId },
		});
		expect(afterSwitchRes.shortCircuited).toBe(true);
		expect(afterSwitchRes.hits).toHaveLength(0);
	});

	it("零向量不触发 NaN 误匹配，且递归文件夹作用域遇到已入回收站子目录时停止下钻", async () => {
		const aiZero = createControlledAi(() =>
			Array.from({ length: AI_EMBEDDING_COLUMN_DIMENSIONS }, () => 0),
		);
		await configureAi(aiZero, {
			embeddingModel: "bge-m3",
			minSimilarity: 0.25,
		});

		const activeFolder = await createFolder("active-branch");
		const trashedSubFolder = await createFolder("trashed-branch", activeFolder);
		const fileUnderTrashedFolder = await createAndIndexFile(aiZero, {
			name: "hidden.md",
			parentId: trashedSubFolder,
			content: "子目录被软删后其中的文件不应被检索到。",
		});
		const activeFile = await createAndIndexFile(aiZero, {
			name: "visible.md",
			parentId: activeFolder,
			content: "活跃分支上的正常可见文档。",
		});

		// 将中间子目录标为已软删（即使未递归标记子节点，CTE 也应停止下钻）
		await db
			.update(driveNodes)
			.set({ deletedAt: new Date("2026-12-16T09:30:00.000Z") })
			.where(eq(driveNodes.id, trashedSubFolder));

		// 零向量 + 无匹配词 -> 不得因 NaN >= 0.25 误通过门控
		const zeroRes = await aiZero.retrieve({
			query: "火星基地",
			scope: { scopeType: "folder", scopeNodeId: activeFolder },
		});
		expect(zeroRes.shortCircuited).toBe(true);
		expect(zeroRes.hits).toHaveLength(0);

		// 关键词命中时也只能命中活跃分支文件，绝不下钻到已软删子目录
		const kwRes = await aiZero.retrieve({
			query: "文档",
			scope: { scopeType: "folder", scopeNodeId: activeFolder },
		});
		expect(kwRes.hits.map((h) => h.nodeId)).toEqual([activeFile]);
		expect(kwRes.hits.map((h) => h.nodeId)).not.toContain(
			fileUnderTrashedFolder,
		);
	});

	it("关闭 sendDimensions 后，后台索引与混合检索请求体均不附带 dimensions 字段并正常完成召回", async () => {
		const seenBodies: Array<Record<string, unknown>> = [];
		const strictBgeFetch: FetchLike = async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as Record<
				string,
				unknown
			>;
			seenBodies.push(body);
			if ("dimensions" in body) {
				return new Response(
					JSON.stringify({
						error: { message: "dimensions is not supported for BAAI/bge-m3" },
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				);
			}
			const inputs = Array.isArray(body.input)
				? (body.input as string[])
				: [String(body.input ?? "")];
			return new Response(
				JSON.stringify({
					model: "BAAI/bge-m3",
					data: inputs.map((text, index) => ({
						index,
						embedding: text.includes("原生维度")
							? makeSparseVector({ 0: 1 })
							: makeSparseVector({ 1: 1 }),
					})),
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		};

		const aiBge = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			storage,
			fetch: strictBgeFetch,
		});

		await aiBge.updateConfig({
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
				model: "BAAI/bge-m3",
				dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				sendDimensions: false,
				timeoutMs: 30_000,
			},
			retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
		});

		const fileId = await createAndIndexFile(aiBge, {
			name: "bge-m3-note.md",
			content:
				"BAAI/bge-m3 是原生维度为 1024 的向量化模型，不应在请求体中附带 dimensions。",
		});

		const retrievalRes = await aiBge.retrieve({
			query: "原生维度",
			scope: { scopeType: "file", scopeNodeId: fileId },
		});
		expect(retrievalRes.shortCircuited).toBe(false);
		expect(retrievalRes.hits).toHaveLength(1);
		expect(retrievalRes.hits[0]?.nodeId).toBe(fileId);

		expect(seenBodies.length).toBeGreaterThanOrEqual(2);
		for (const body of seenBodies) {
			expect("dimensions" in body).toBe(false);
		}
	});
});
