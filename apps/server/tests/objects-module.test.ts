import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";

import type { StorageService } from "@cloudstorage/api/context";
import {
	collectSubtreeNodeIds,
	createObjectModule,
	isObjectError,
	isThumbnailEligible,
	type ObjectModule,
} from "@cloudstorage/api/objects";
import {
	createDb,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
} from "@cloudstorage/db";
import type {
	ByteSource,
	GetObjectResult,
	ObjectRange,
	ObjectStat,
	StorageAdapter,
} from "@cloudstorage/storage";
import sharp from "sharp";
import unzipper from "unzipper";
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
	createMemoryStorageService,
	type MemoryStorageService,
} from "./helpers/memory-ports";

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
	throw new Error("未配置 DATABASE_URL，无法运行对象模块测试");
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected promise to reject");
}

describe("object module", () => {
	let db: Database;
	let connection: StorageConnectionRow;
	let storage: MemoryStorageService;
	let module: ObjectModule;
	let tempRootDir: string;
	const trackedNodeIds: string[] = [];
	let nameSeq = 0;

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
	});

	afterAll(async () => {
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-objects-"));
		storage = createMemoryStorageService(tempRootDir);
		module = createObjectModule({ db, storage });
		const id = `conn_obj_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		const [row] = await db
			.insert(storageConnections)
			.values({
				id,
				name: `对象模块测试连接 ${id}`,
				type: "local",
				isDefault: false,
				basePath: "",
				enabled: true,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试存储连接失败");
		connection = row;
		trackedNodeIds.length = 0;
		nameSeq = 0;
	});

	afterEach(async () => {
		if (trackedNodeIds.length > 0) {
			await db
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, trackedNodeIds));
			await db.delete(driveNodes).where(inArray(driveNodes.id, trackedNodeIds));
		}
		await db
			.delete(storageConnections)
			.where(eq(storageConnections.id, connection.id));
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	async function insertNode(input: {
		parentId?: string | null;
		name?: string;
		type?: "file" | "folder";
		deletedAt?: Date | null;
		mimeType?: string | null;
		size?: number;
	}): Promise<DriveNodeRow> {
		const id = `node_obj_${randomUUID().replace(/-/g, "")}`;
		const name = input.name ?? `item-${nameSeq++}-${randomUUID().slice(0, 8)}`;
		const now = new Date();
		const [row] = await db
			.insert(driveNodes)
			.values({
				id,
				parentId: input.parentId ?? null,
				parentKey: input.parentId ?? "root",
				name,
				nameNormalized: name.toLowerCase(),
				type: input.type ?? "file",
				size: input.size ?? 0,
				mimeType: input.mimeType ?? null,
				deletedAt: input.deletedAt ?? null,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试节点失败");
		trackedNodeIds.push(id);
		return row;
	}

	async function insertPlacement(
		nodeId: string,
		input: {
			objectKey: string;
			size?: number;
			checksum?: string | null;
			status?: string;
			connectionId?: string;
		},
	) {
		const id = `plc_obj_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		const [row] = await db
			.insert(objectPlacements)
			.values({
				id,
				nodeId,
				connectionId: input.connectionId ?? connection.id,
				objectKey: input.objectKey,
				size: input.size ?? 0,
				checksum: input.checksum ?? null,
				status: input.status ?? "active",
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试对象放置失败");
		return row;
	}

	async function putObject(
		key: string,
		content: string | Buffer,
		options?: { contentType?: string | null },
	): Promise<void> {
		await storage
			.adapterFor(connection)
			.putObject(
				key,
				Buffer.isBuffer(content) ? content : Buffer.from(content),
				options,
			);
	}

	async function readStream(stream: NodeJS.ReadableStream): Promise<string> {
		const chunks: Buffer[] = [];
		for await (const chunk of stream) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		return Buffer.concat(chunks).toString("utf8");
	}

	async function readZipEntries(
		stream: Readable,
	): Promise<{ path: string; content: string }[]> {
		const chunks: Buffer[] = [];
		for await (const chunk of stream) {
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		}
		const directory = await unzipper.Open.buffer(Buffer.concat(chunks));
		const entries: { path: string; content: string }[] = [];
		for (const file of directory.files) {
			entries.push({
				path: file.path,
				content:
					file.type === "Directory"
						? ""
						: (await file.buffer()).toString("utf8"),
			});
		}
		return entries;
	}

	/** 读完返回流：要么拿到完整字节，要么拿到流中途发出的错误，用于断言中止场景。 */
	async function readZipOutcome(
		stream: Readable,
	): Promise<{ buffer: Buffer; error: unknown }> {
		const chunks: Buffer[] = [];
		try {
			for await (const chunk of stream) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
			}
			return { buffer: Buffer.concat(chunks), error: null };
		} catch (error) {
			return { buffer: Buffer.concat(chunks), error };
		}
	}

	function createBrokenStorage(failures: {
		get?: boolean;
		stat?: boolean;
		put?: boolean;
	}): StorageService {
		return {
			...storage,
			adapterFor(target) {
				const inner = storage.adapterFor(target);
				const adapter: StorageAdapter = {
					...inner,
					async getObject(
						key: string,
						range?: ObjectRange,
					): Promise<GetObjectResult> {
						if (failures.get) {
							throw new Error("simulated storage get failure");
						}
						return inner.getObject(key, range);
					},
					async statObject(key: string): Promise<ObjectStat | null> {
						if (failures.stat) {
							throw new Error("simulated storage stat failure");
						}
						return inner.statObject(key);
					},
					async putObject(
						key: string,
						body: ByteSource,
						putOptions?: {
							contentType?: string | null;
							contentLength?: number | null;
						},
					): Promise<{ etag?: string }> {
						if (failures.put) {
							throw new Error("simulated storage put failure");
						}
						return inner.putObject(key, body, putOptions);
					},
				};
				return adapter;
			},
		};
	}

	describe("对象放置与文件解析", () => {
		it("findActivePlacement 只返回活跃放置并带上所属连接", async () => {
			const file = await insertNode({ type: "file", name: "report.txt" });
			const inactive = await insertPlacement(file.id, {
				objectKey: "objects/inactive",
				status: "inactive",
			});
			const active = await insertPlacement(file.id, {
				objectKey: "objects/report",
				size: 12,
			});

			const found = await module.findActivePlacement(file.id);
			expect(found?.placement.id).toBe(active.id);
			expect(found?.placement.id).not.toBe(inactive.id);
			expect(found?.placement.objectKey).toBe("objects/report");
			expect(found?.connection.id).toBe(connection.id);
		});

		it("resolveFile 返回节点、活跃放置与连接；缺少活跃放置时抛 placement_missing", async () => {
			const file = await insertNode({ type: "file", name: "resolved.txt" });
			const placement = await insertPlacement(file.id, {
				objectKey: "objects/resolved",
			});

			const resolved = await module.resolveFile(file.id);
			expect(resolved.node.id).toBe(file.id);
			expect(resolved.placement.id).toBe(placement.id);
			expect(resolved.connection.id).toBe(connection.id);

			const orphan = await insertNode({ type: "file", name: "orphan.txt" });
			expect(await module.findActivePlacement(orphan.id)).toBeNull();
			const error = await captureError(module.resolveFile(orphan.id));
			expect(isObjectError(error)).toBe(true);
			expect((error as { code: string }).code).toBe("placement_missing");
		});

		it("节点不存在、已软删、非文件分别抛稳定错误码", async () => {
			const missing = await captureError(
				module.resolveFile(`node_missing_${randomUUID()}`),
			);
			expect(isObjectError(missing)).toBe(true);
			expect((missing as { code: string }).code).toBe("node_not_found");

			const deleted = await insertNode({
				type: "file",
				name: "deleted.txt",
				deletedAt: new Date(),
			});
			await insertPlacement(deleted.id, { objectKey: "objects/deleted" });
			const deletedError = await captureError(module.resolveFile(deleted.id));
			expect(isObjectError(deletedError)).toBe(true);
			expect((deletedError as { code: string }).code).toBe("node_deleted");

			const folder = await insertNode({ type: "folder", name: "folder" });
			const notFile = await captureError(module.resolveFile(folder.id));
			expect(isObjectError(notFile)).toBe(true);
			expect((notFile as { code: string }).code).toBe("not_a_file");

			// 已删除文件夹先判 node_deleted（410），不能先判类型成 not_a_file（400）。
			const deletedFolder = await insertNode({
				type: "folder",
				name: "deleted-folder",
				deletedAt: new Date(),
			});
			const deletedFolderError = await captureError(
				module.resolveFile(deletedFolder.id),
			);
			expect(isObjectError(deletedFolderError)).toBe(true);
			expect((deletedFolderError as { code: string }).code).toBe(
				"node_deleted",
			);
		});
	});

	describe("对象内容读取、写入与流式哈希", () => {
		it("readObject 返回完整内容并支持 Range 读取", async () => {
			const file = await insertNode({
				type: "file",
				name: "range.txt",
				size: 10,
			});
			const placement = await insertPlacement(file.id, {
				objectKey: "objects/range",
				size: 10,
			});
			await putObject("objects/range", "0123456789");

			const full = await module.readObject(file.id);
			expect(full.node.id).toBe(file.id);
			expect(full.placement.id).toBe(placement.id);
			expect(full.connection.id).toBe(connection.id);
			expect(full.object.size).toBe(10);
			expect(full.object.contentLength).toBe(10);
			expect(await readStream(full.object.stream)).toBe("0123456789");

			const ranged = await module.readObject(file.id, { start: 2, end: 5 });
			expect(ranged.object.range).toEqual({ start: 2, end: 5, total: 10 });
			expect(ranged.object.contentLength).toBe(4);
			expect(await readStream(ranged.object.stream)).toBe("2345");
		});

		it("statFile 与按对象键读取返回元数据与内容，缺失对象时 stat 为 null", async () => {
			const file = await insertNode({
				type: "file",
				name: "stat.txt",
				size: 7,
			});
			await insertPlacement(file.id, {
				objectKey: "objects/stat",
				size: 7,
			});
			await putObject("objects/stat", "0123456", { contentType: "text/plain" });

			const stat = await module.statFile(file.id);
			expect(stat.node.id).toBe(file.id);
			expect(stat.stat?.size).toBe(7);
			expect(stat.stat?.contentType).toBe("text/plain");

			const keyStat = await module.statObjectByKey(
				connection.id,
				"objects/stat",
			);
			expect(keyStat?.size).toBe(7);
			expect(
				await module.statObjectByKey(connection.id, "objects/missing"),
			).toBeNull();

			const byKey = await module.readObjectByKey(
				connection.id,
				"objects/stat",
				{
					start: 1,
					end: 2,
				},
			);
			expect(byKey.range).toEqual({ start: 1, end: 2, total: 7 });
			expect(await readStream(byKey.stream)).toBe("12");

			const orphan = await insertNode({
				type: "file",
				name: "stat-orphan.txt",
			});
			await insertPlacement(orphan.id, { objectKey: "objects/absent" });
			const orphanStat = await module.statFile(orphan.id);
			expect(orphanStat.stat).toBeNull();
		});

		it("hashStream 流式计算 SHA-256（已知向量）", async () => {
			const hash = await module.hashStream(
				Readable.from([Buffer.from("a"), Buffer.from("b"), Buffer.from("c")]),
			);
			expect(hash).toBe(
				"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			);
		});

		it("writeObject 支持 Buffer 与流式写入，返回大小与 SHA-256", async () => {
			const bufferResult = await module.writeObject({
				connectionId: connection.id,
				objectKey: "objects/written-buffer",
				body: Buffer.from("abc"),
				contentType: "text/plain",
			});
			expect(bufferResult).toEqual({
				size: 3,
				checksum:
					"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			});
			expect(
				storage.readObject(connection.id, "objects/written-buffer")?.toString(),
			).toBe("abc");

			const streamResult = await module.writeObject({
				connectionId: connection.id,
				objectKey: "objects/written-stream",
				body: Readable.from([
					Buffer.from("a"),
					Buffer.from("b"),
					Buffer.from("c"),
				]),
				contentType: "text/plain",
				contentLength: 3,
			});
			expect(streamResult).toEqual({
				size: 3,
				checksum:
					"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
			});
			expect(
				storage.readObject(connection.id, "objects/written-stream")?.toString(),
			).toBe("abc");
			const writtenStat = await storage
				.adapterFor(connection)
				.statObject("objects/written-stream");
			expect(writtenStat?.contentType).toBe("text/plain");
		});

		it("适配器读取与写入异常包装为稳定错误码", async () => {
			const file = await insertNode({
				type: "file",
				name: "broken.txt",
				size: 5,
			});
			await insertPlacement(file.id, { objectKey: "objects/broken" });
			await putObject("objects/broken", "12345");

			const readBroken = createObjectModule({
				db,
				storage: createBrokenStorage({ get: true, stat: true }),
			});
			const getError = await captureError(readBroken.readObject(file.id));
			expect(isObjectError(getError)).toBe(true);
			expect((getError as { code: string }).code).toBe("object_read_failed");

			const statError = await captureError(readBroken.statFile(file.id));
			expect((statError as { code: string }).code).toBe("object_read_failed");

			const byKeyGetError = await captureError(
				readBroken.readObjectByKey(connection.id, "objects/broken"),
			);
			expect((byKeyGetError as { code: string }).code).toBe(
				"object_read_failed",
			);

			const byKeyStatError = await captureError(
				readBroken.statObjectByKey(connection.id, "objects/broken"),
			);
			expect((byKeyStatError as { code: string }).code).toBe(
				"object_read_failed",
			);

			const writeBroken = createObjectModule({
				db,
				storage: createBrokenStorage({ put: true }),
			});
			const writeError = await captureError(
				writeBroken.writeObject({
					connectionId: connection.id,
					objectKey: "objects/failed-write",
					body: Buffer.from("x"),
				}),
			);
			expect(isObjectError(writeError)).toBe(true);
			expect((writeError as { code: string }).code).toBe("object_write_failed");

			// 对象不存在（适配器抛错）同样归为读取失败。
			const missingObjectFile = await insertNode({
				type: "file",
				name: "missing-object.txt",
			});
			await insertPlacement(missingObjectFile.id, {
				objectKey: "objects/not-there",
			});
			const missingError = await captureError(
				module.readObject(missingObjectFile.id),
			);
			expect((missingError as { code: string }).code).toBe(
				"object_read_failed",
			);
		});
	});

	describe("两种子树遍历", () => {
		async function buildTree() {
			const deletedAt = new Date();
			const root = await insertNode({ type: "folder", name: "Root" });
			const fileA = await insertNode({
				parentId: root.id,
				name: "a.txt",
				type: "file",
			});
			const sub = await insertNode({
				parentId: root.id,
				name: "Sub",
				type: "folder",
			});
			const fileB = await insertNode({
				parentId: sub.id,
				name: "b.txt",
				type: "file",
			});
			const deletedFile = await insertNode({
				parentId: root.id,
				name: "d.txt",
				type: "file",
				deletedAt,
			});
			const gone = await insertNode({
				parentId: root.id,
				name: "Gone",
				type: "folder",
				deletedAt,
			});
			const goneChild = await insertNode({
				parentId: gone.id,
				name: "GoneChild",
				type: "folder",
				deletedAt,
			});
			const goneLeaf = await insertNode({
				parentId: goneChild.id,
				name: "c.txt",
				type: "file",
				deletedAt,
			});
			// 已删除文件夹下挂一个仍活跃的子文件：活跃遍历不应下钻到已删除子节点。
			const hidden = await insertNode({
				parentId: root.id,
				name: "Hidden",
				type: "folder",
				deletedAt,
			});
			const hiddenChild = await insertNode({
				parentId: hidden.id,
				name: "inside.txt",
				type: "file",
			});
			return {
				root,
				fileA,
				sub,
				fileB,
				deletedFile,
				gone,
				goneChild,
				goneLeaf,
				hidden,
				hiddenChild,
			};
		}

		it("collectPathEntries 生成带路径的文件条目：跳过已删除节点且不下钻", async () => {
			const tree = await buildTree();
			const entries = await module.collectPathEntries([tree.root.id]);
			expect(entries.map((entry) => entry.path).sort()).toEqual([
				"Root/Sub/b.txt",
				"Root/a.txt",
			]);
			expect(entries.find((entry) => entry.path === "Root/a.txt")?.id).toBe(
				tree.fileA.id,
			);
			expect(entries.find((entry) => entry.path === "Root/Sub/b.txt")?.id).toBe(
				tree.fileB.id,
			);

			// 根文件条目名即文件名；已删除根与不存在根不产生条目。
			expect(await module.collectPathEntries([tree.fileA.id])).toEqual([
				{ id: tree.fileA.id, path: "a.txt" },
			]);
			expect(await module.collectPathEntries([tree.gone.id])).toEqual([]);
			expect(
				await module.collectPathEntries([`node_missing_${randomUUID()}`]),
			).toEqual([]);
		});

		it("collectNodeIds 默认只返回活跃节点，不进入已删除子节点", async () => {
			const tree = await buildTree();
			const ids = await module.collectNodeIds([tree.root.id]);
			expect(new Set(ids)).toEqual(
				new Set([tree.root.id, tree.fileA.id, tree.sub.id, tree.fileB.id]),
			);
			expect(await module.collectNodeIds([tree.gone.id])).toEqual([]);
		});

		it("collectNodeIds includeDeleted 返回完整子树（含嵌套已删除），供恢复与清理使用", async () => {
			const tree = await buildTree();
			const ids = await module.collectNodeIds([tree.root.id], {
				includeDeleted: true,
			});
			expect(new Set(ids)).toEqual(
				new Set([
					tree.root.id,
					tree.fileA.id,
					tree.sub.id,
					tree.fileB.id,
					tree.deletedFile.id,
					tree.gone.id,
					tree.goneChild.id,
					tree.goneLeaf.id,
					tree.hidden.id,
					tree.hiddenChild.id,
				]),
			);

			// 从已删除根出发必须能下钻到嵌套已删除的后代，回收站恢复与彻底清理依赖这一点。
			const goneSubtree = await module.collectNodeIds([tree.gone.id], {
				includeDeleted: true,
			});
			expect(new Set(goneSubtree)).toEqual(
				new Set([tree.gone.id, tree.goneChild.id, tree.goneLeaf.id]),
			);
		});

		it("collectSubtreeNodeIds 与模块遍历规则一致，支持 includeDeleted", async () => {
			const tree = await buildTree();
			const active = await collectSubtreeNodeIds(db, [tree.root.id]);
			expect(new Set(active)).toEqual(
				new Set([tree.root.id, tree.fileA.id, tree.sub.id, tree.fileB.id]),
			);
			const full = await collectSubtreeNodeIds(db, [tree.root.id], {
				includeDeleted: true,
			});
			expect(new Set(full)).toEqual(
				new Set([
					tree.root.id,
					tree.fileA.id,
					tree.sub.id,
					tree.fileB.id,
					tree.deletedFile.id,
					tree.gone.id,
					tree.goneChild.id,
					tree.goneLeaf.id,
					tree.hidden.id,
					tree.hiddenChild.id,
				]),
			);
			const goneSubtree = await collectSubtreeNodeIds(db, [tree.gone.id], {
				includeDeleted: true,
			});
			expect(new Set(goneSubtree)).toEqual(
				new Set([tree.gone.id, tree.goneChild.id, tree.goneLeaf.id]),
			);
		});
	});

	describe("缩略图资格、路径与生成", () => {
		it("isThumbnailEligible 只接受非 SVG 图片 MIME", () => {
			expect(isThumbnailEligible("image/png")).toBe(true);
			expect(isThumbnailEligible("image/jpeg")).toBe(true);
			expect(isThumbnailEligible("image/svg+xml")).toBe(false);
			expect(isThumbnailEligible("text/plain")).toBe(false);
			expect(isThumbnailEligible(null)).toBe(false);
			expect(isThumbnailEligible(undefined)).toBe(false);
			expect(isThumbnailEligible("")).toBe(false);
		});

		it("thumbnailPath 每次动态读取 storage.rootDir 并拼接 .thumbnails/<nodeId>.webp", async () => {
			const file = await insertNode({ type: "file", name: "thumb.png" });
			expect(module.thumbnailPath(file.id)).toBe(
				join(tempRootDir, ".thumbnails", `${file.id}.webp`),
			);

			const movedRoot = join(tempRootDir, "moved-root");
			storage.rootDir = movedRoot;
			expect(module.thumbnailPath(file.id)).toBe(
				join(movedRoot, ".thumbnails", `${file.id}.webp`),
			);
			storage.rootDir = tempRootDir;
		});

		it("generateThumbnail 对不存在/已删/文件夹/非图片/SVG/无放置直接跳过且不抛错", async () => {
			expect(
				await module.generateThumbnail(`node_missing_${randomUUID()}`),
			).toEqual({ status: "skipped", reason: "node_missing" });

			const deleted = await insertNode({
				type: "file",
				name: "deleted.png",
				mimeType: "image/png",
				deletedAt: new Date(),
			});
			await insertPlacement(deleted.id, {
				objectKey: "objects/deleted.png",
			});
			expect(await module.generateThumbnail(deleted.id)).toEqual({
				status: "skipped",
				reason: "deleted",
			});

			const folder = await insertNode({ type: "folder", name: "folder" });
			expect(await module.generateThumbnail(folder.id)).toEqual({
				status: "skipped",
				reason: "not_file",
			});

			const text = await insertNode({
				type: "file",
				name: "note.txt",
				mimeType: "text/plain",
			});
			await insertPlacement(text.id, { objectKey: "objects/note.txt" });
			expect(await module.generateThumbnail(text.id)).toEqual({
				status: "skipped",
				reason: "not_image",
			});

			const noMime = await insertNode({ type: "file", name: "unknown.bin" });
			await insertPlacement(noMime.id, {
				objectKey: "objects/unknown.bin",
			});
			expect(await module.generateThumbnail(noMime.id)).toEqual({
				status: "skipped",
				reason: "not_image",
			});

			const svg = await insertNode({
				type: "file",
				name: "icon.svg",
				mimeType: "image/svg+xml",
			});
			await insertPlacement(svg.id, { objectKey: "objects/icon.svg" });
			expect(await module.generateThumbnail(svg.id)).toEqual({
				status: "skipped",
				reason: "svg",
			});

			const noPlacement = await insertNode({
				type: "file",
				name: "lonely.png",
				mimeType: "image/png",
			});
			expect(await module.generateThumbnail(noPlacement.id)).toEqual({
				status: "skipped",
				reason: "placement_missing",
			});

			expect(existsSync(join(tempRootDir, ".thumbnails"))).toBe(false);
		});

		it("generateThumbnail 为图片生成 320 内缩放的 webp 缩略图并清理临时文件", async () => {
			const image = await sharp({
				create: {
					width: 640,
					height: 480,
					channels: 3,
					background: { r: 200, g: 30, b: 30 },
				},
			})
				.png()
				.toBuffer();
			const file = await insertNode({
				type: "file",
				name: "photo.png",
				mimeType: "image/png",
				size: image.length,
			});
			await insertPlacement(file.id, {
				objectKey: "objects/photo.png",
				size: image.length,
			});
			await putObject("objects/photo.png", image, {
				contentType: "image/png",
			});

			const expectedPath = join(tempRootDir, ".thumbnails", `${file.id}.webp`);
			const result = await module.generateThumbnail(file.id);
			expect(result).toEqual({ status: "generated", path: expectedPath });

			const metadata = await sharp(expectedPath).metadata();
			expect(metadata.format).toBe("webp");
			expect(metadata.width).toBe(320);
			expect(metadata.height).toBe(240);
			expect(readdirSync(join(tempRootDir, ".thumbnails"))).toEqual([
				`${file.id}.webp`,
			]);
		});

		it("generateThumbnail 读取源对象失败时抛 object_read_failed", async () => {
			const file = await insertNode({
				type: "file",
				name: "broken.png",
				mimeType: "image/png",
			});
			await insertPlacement(file.id, {
				objectKey: "objects/missing-source.png",
			});
			const error = await captureError(module.generateThumbnail(file.id));
			expect(isObjectError(error)).toBe(true);
			expect((error as { code: string }).code).toBe("object_read_failed");
		});

		it("generateThumbnail 图片处理失败时抛出并清理临时文件", async () => {
			const file = await insertNode({
				type: "file",
				name: "corrupt.png",
				mimeType: "image/png",
				size: 8,
			});
			await insertPlacement(file.id, {
				objectKey: "objects/corrupt.png",
				size: 8,
			});
			await putObject("objects/corrupt.png", "not-image", {
				contentType: "image/png",
			});

			await expect(module.generateThumbnail(file.id)).rejects.toThrow();
			const thumbDir = join(tempRootDir, ".thumbnails");
			const leftovers = existsSync(thumbDir) ? readdirSync(thumbDir) : [];
			expect(leftovers).toEqual([]);
		});
	});

	describe("同步目标对象放置登记", () => {
		it("ensureTargetPlacement 幂等登记活跃放置并使用注入时钟", async () => {
			const file = await insertNode({ type: "file", name: "synced.txt" });
			const fixedNow = new Date("2026-03-04T05:06:07.000Z");
			const timedModule = createObjectModule({
				db,
				storage,
				now: () => fixedNow,
			});

			const first = await timedModule.ensureTargetPlacement({
				nodeId: file.id,
				connectionId: connection.id,
				objectKey: "objects/target",
				size: 42,
				checksum: "checksum-42",
			});
			expect(first).toBe("created");

			const rows = await db
				.select()
				.from(objectPlacements)
				.where(eq(objectPlacements.nodeId, file.id));
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				nodeId: file.id,
				connectionId: connection.id,
				objectKey: "objects/target",
				size: 42,
				checksum: "checksum-42",
				status: "active",
			});
			expect(rows[0]?.createdAt.toISOString()).toBe(fixedNow.toISOString());
			expect(rows[0]?.updatedAt.toISOString()).toBe(fixedNow.toISOString());

			const second = await timedModule.ensureTargetPlacement({
				nodeId: file.id,
				connectionId: connection.id,
				objectKey: "objects/target-2",
				size: 99,
				checksum: null,
			});
			expect(second).toBe("existing");
			const after = await db
				.select()
				.from(objectPlacements)
				.where(eq(objectPlacements.nodeId, file.id));
			expect(after).toHaveLength(1);
			expect(after[0]?.objectKey).toBe("objects/target");
			expect(after[0]?.size).toBe(42);
		});

		it("已有非活跃放置时仍登记新的活跃放置", async () => {
			const file = await insertNode({ type: "file", name: "inactive.txt" });
			await insertPlacement(file.id, {
				objectKey: "objects/old",
				status: "inactive",
			});

			const result = await module.ensureTargetPlacement({
				nodeId: file.id,
				connectionId: connection.id,
				objectKey: "objects/new",
				size: 7,
				checksum: null,
			});
			expect(result).toBe("created");

			const rows = await db
				.select()
				.from(objectPlacements)
				.where(eq(objectPlacements.nodeId, file.id));
			expect(rows).toHaveLength(2);
			const active = rows.filter((row) => row.status === "active");
			expect(active).toHaveLength(1);
			expect(active[0]?.objectKey).toBe("objects/new");
		});
	});

	describe("ZIP 打包", () => {
		function createStreamFailingStorage(failKey: string): StorageService {
			return {
				...storage,
				adapterFor(target) {
					const inner = storage.adapterFor(target);
					return {
						...inner,
						async getObject(
							key: string,
							range?: ObjectRange,
						): Promise<GetObjectResult> {
							if (key !== failKey) return inner.getObject(key, range);
							const base = await inner.getObject(key, range);
							let emitted = false;
							const stream = new Readable({
								read() {
									if (emitted) return;
									emitted = true;
									this.push(Buffer.from("partial"));
									this.destroy(new Error("simulated stream read failure"));
								},
							});
							return { ...base, stream };
						},
						statObject: inner.statObject.bind(inner),
					};
				},
			};
		}

		async function addStoredFile(
			input: { parentId?: string | null; name: string },
			content: string,
		): Promise<DriveNodeRow> {
			const node = await insertNode({
				parentId: input.parentId ?? null,
				type: "file",
				name: input.name,
				size: Buffer.byteLength(content),
			});
			const objectKey = `objects/zip-${node.id}`;
			await insertPlacement(node.id, {
				objectKey,
				size: Buffer.byteLength(content),
			});
			await putObject(objectKey, content);
			return node;
		}

		it("归档形态：根文件夹不写目录条，文件路径为 <rootName>/...，根文件用根显示名", async () => {
			const folderA = await insertNode({ type: "folder", name: "FolderA" });
			await addStoredFile({ parentId: folderA.id, name: "a.txt" }, "a-content");
			const sub = await insertNode({
				parentId: folderA.id,
				type: "folder",
				name: "Sub",
			});
			await addStoredFile({ parentId: sub.id, name: "b.txt" }, "b-content");
			const folderB = await insertNode({ type: "folder", name: "FolderB" });
			await addStoredFile({ parentId: folderB.id, name: "c.txt" }, "c-content");
			const rootFile = await addStoredFile({ name: "top.txt" }, "root-content");

			const entries = await readZipEntries(
				await module.packZip({
					roots: [
						{ id: folderA.id, name: "A-alias" },
						{ id: rootFile.id, name: "renamed.txt" },
						{ id: folderB.id, name: "FolderB" },
					],
				}),
			);
			expect(entries).toEqual([
				{ path: "A-alias/a.txt", content: "a-content" },
				{ path: "A-alias/Sub/b.txt", content: "b-content" },
				{ path: "renamed.txt", content: "root-content" },
				{ path: "FolderB/c.txt", content: "c-content" },
			]);
		});

		it("数据面形态：文件夹根目录条按根顺序先于文件条，根文件不写目录条；空文件夹仍写目录条", async () => {
			const folderA = await insertNode({ type: "folder", name: "FolderA" });
			await addStoredFile({ parentId: folderA.id, name: "a.txt" }, "a-content");
			const folderB = await insertNode({ type: "folder", name: "FolderB" });
			await addStoredFile({ parentId: folderB.id, name: "b.txt" }, "b-content");
			const emptyFolder = await insertNode({ type: "folder", name: "Empty" });
			const rootFile = await addStoredFile({ name: "top.txt" }, "root-content");
			let continueCalls = 0;

			const entries = await readZipEntries(
				await module.packZip({
					roots: [
						{ id: folderA.id, name: "A", includeDirectoryEntry: true },
						{ id: rootFile.id, name: "top.txt", includeDirectoryEntry: true },
						{ id: folderB.id, name: "B", includeDirectoryEntry: true },
						{ id: emptyFolder.id, name: "Empty", includeDirectoryEntry: true },
					],
					shouldContinue: () => {
						continueCalls += 1;
						return true;
					},
				}),
			);
			expect(entries).toEqual([
				{ path: "A/", content: "" },
				{ path: "B/", content: "" },
				{ path: "Empty/", content: "" },
				{ path: "A/a.txt", content: "a-content" },
				{ path: "top.txt", content: "root-content" },
				{ path: "B/b.txt", content: "b-content" },
			]);
			// 目录条 3 个 + 文件条 3 个，每个条目边界调用一次。
			expect(continueCalls).toBe(6);
		});

		it("空根与空文件夹：归档形态不写空目录条，空 roots 产出合法空 ZIP；省略根名用节点名", async () => {
			const emptyFolder = await insertNode({ type: "folder", name: "Empty" });
			const entries = await readZipEntries(
				await module.packZip({ roots: [{ id: emptyFolder.id }] }),
			);
			expect(entries).toEqual([]);

			const namedFolder = await insertNode({ type: "folder", name: "Named" });
			await addStoredFile(
				{ parentId: namedFolder.id, name: "x.txt" },
				"x-content",
			);
			const namedEntries = await readZipEntries(
				await module.packZip({ roots: [{ id: namedFolder.id }] }),
			);
			expect(namedEntries).toEqual([
				{ path: "Named/x.txt", content: "x-content" },
			]);

			const rootFile = await addStoredFile(
				{ name: "solo.txt" },
				"solo-content",
			);
			const fileEntries = await readZipEntries(
				await module.packZip({ roots: [{ id: rootFile.id }] }),
			);
			expect(fileEntries).toEqual([
				{ path: "solo.txt", content: "solo-content" },
			]);

			const emptyZip = await readZipEntries(
				await module.packZip({ roots: [] }),
			);
			expect(emptyZip).toEqual([]);
		});

		it("根名省略与缺失：onSkipped.path 回退到节点名或 id", async () => {
			const missingId = `node_missing_${randomUUID()}`;
			const deleted = await insertNode({
				type: "file",
				name: "deleted-name.txt",
				deletedAt: new Date(),
			});
			const skipped: {
				id: string | null;
				path: string | null;
				reason: string;
			}[] = [];
			const outcome = await readZipOutcome(
				await module.packZip({
					roots: [{ id: missingId }, { id: deleted.id }],
					onSkipped: (entry) => {
						skipped.push(entry);
					},
				}),
			);
			expect(outcome.error).toBeNull();
			expect(skipped).toEqual([
				{ id: missingId, path: missingId, reason: "node_missing" },
				{ id: deleted.id, path: "deleted-name.txt", reason: "deleted" },
			]);
			const parsed = await unzipper.Open.buffer(outcome.buffer);
			expect(parsed.files).toEqual([]);
		});

		it("跳过：根缺失/已删、已删子节点不下钻、无活跃放置；跳过项计入 total/processed 且先于 onProgress", async () => {
			const folder = await insertNode({ type: "folder", name: "Root" });
			await addStoredFile(
				{ parentId: folder.id, name: "ok.txt" },
				"ok-content",
			);
			await insertNode({
				parentId: folder.id,
				type: "file",
				name: "orphan.txt",
			});
			const deletedFile = await insertNode({
				parentId: folder.id,
				type: "file",
				name: "gone.txt",
				deletedAt: new Date(),
			});
			const goneFolder = await insertNode({
				parentId: folder.id,
				type: "folder",
				name: "Gone",
				deletedAt: new Date(),
			});
			// 已删除文件夹下仍活跃的子节点既不应入包，也不应被下钻或回调。
			const hidden = await insertNode({
				parentId: goneFolder.id,
				type: "file",
				name: "hidden.txt",
			});
			const deletedRoot = await insertNode({
				type: "folder",
				name: "DeletedRoot",
				deletedAt: new Date(),
			});
			const missingId = `node_missing_${randomUUID()}`;

			const events: { type: "skipped" | "progress"; value: unknown }[] = [];
			const skipped: {
				id: string | null;
				path: string | null;
				reason: string;
			}[] = [];
			const progress: { processed: number; total: number; path: string }[] = [];
			const entries = await readZipEntries(
				await module.packZip({
					roots: [
						{ id: missingId, name: "Missing" },
						{ id: deletedRoot.id, name: "DeletedRoot" },
						{ id: folder.id, name: "Root" },
					],
					onSkipped: (entry) => {
						events.push({ type: "skipped", value: entry });
						skipped.push(entry);
					},
					onProgress: (event) => {
						events.push({ type: "progress", value: event });
						progress.push(event);
					},
				}),
			);

			expect(entries).toEqual([{ path: "Root/ok.txt", content: "ok-content" }]);
			expect(skipped).toHaveLength(5);
			expect(skipped).toEqual(
				expect.arrayContaining([
					{ id: missingId, path: "Missing", reason: "node_missing" },
					{ id: deletedRoot.id, path: "DeletedRoot", reason: "deleted" },
					{
						id: deletedFile.id,
						path: "Root/gone.txt",
						reason: "deleted",
					},
					{
						id: goneFolder.id,
						path: "Root/Gone",
						reason: "deleted",
					},
					{
						id: expect.any(String),
						path: "Root/orphan.txt",
						reason: "placement_missing",
					},
				]),
			);
			expect(skipped.some((entry) => entry.id === hidden.id)).toBe(false);
			// 跳过项计入 total/processed：1 个入包文件 + 5 个跳过项。
			expect(progress).toEqual([
				{ processed: 6, total: 6, path: "Root/ok.txt" },
			]);
			// 所有跳过回调都在收集阶段、先于 onProgress。
			const firstProgressIndex = events.findIndex(
				(event) => event.type === "progress",
			);
			expect(firstProgressIndex).toBeGreaterThan(-1);
			expect(
				events.slice(0, firstProgressIndex).every((e) => e.type === "skipped"),
			).toBe(true);
			expect(
				events.slice(firstProgressIndex).every((e) => e.type === "progress"),
			).toBe(true);
		});

		it("预检：对象不存在或 stat 失败直接 reject object_read_failed，不返回流、不调用 onProgress", async () => {
			const missingObject = await insertNode({
				type: "file",
				name: "missing-object.txt",
			});
			await insertPlacement(missingObject.id, {
				objectKey: "objects/zip-absent",
			});
			let progressCalls = 0;
			const missingError = await captureError(
				module.packZip({
					roots: [{ id: missingObject.id }],
					onProgress: () => {
						progressCalls += 1;
					},
				}),
			);
			expect(isObjectError(missingError)).toBe(true);
			expect((missingError as { code: string }).code).toBe(
				"object_read_failed",
			);
			expect(progressCalls).toBe(0);

			const stored = await addStoredFile(
				{ name: "broken-stat.txt" },
				"payload",
			);
			const statBroken = createObjectModule({
				db,
				storage: createBrokenStorage({ stat: true }),
			});
			const statError = await captureError(
				statBroken.packZip({
					roots: [{ id: stored.id }],
					onProgress: () => {
						progressCalls += 1;
					},
				}),
			);
			expect(isObjectError(statError)).toBe(true);
			expect((statError as { code: string }).code).toBe("object_read_failed");
			expect(progressCalls).toBe(0);
		});

		it("读取失败：getObject 流中途失败中止归档并让返回流以 object_read_failed 报错，不静默跳过", async () => {
			const folder = await insertNode({ type: "folder", name: "Root" });
			await addStoredFile({ parentId: folder.id, name: "a.txt" }, "a-content");
			const failFile = await addStoredFile(
				{ parentId: folder.id, name: "b.txt" },
				"b-content",
			);
			await addStoredFile({ parentId: folder.id, name: "c.txt" }, "c-content");
			const failingModule = createObjectModule({
				db,
				storage: createStreamFailingStorage(`objects/zip-${failFile.id}`),
			});
			const progress: { processed: number; total: number; path: string }[] = [];
			const outcome = await readZipOutcome(
				await failingModule.packZip({
					roots: [{ id: folder.id }],
					onProgress: (event) => {
						progress.push(event);
					},
				}),
			);
			expect(isObjectError(outcome.error)).toBe(true);
			expect((outcome.error as { code: string }).code).toBe(
				"object_read_failed",
			);
			expect(progress).toEqual([
				{ processed: 1, total: 3, path: "Root/a.txt" },
			]);
			// 中止后不产出完整 ZIP：要么无法解析，要么缺少后续条目。
			const parsed = await unzipper.Open.buffer(outcome.buffer).catch(
				() => null,
			);
			if (parsed) {
				expect(parsed.files.map((file) => file.path)).not.toContain(
					"Root/c.txt",
				);
			}
		});

		it("读取失败：getObject 调用本身失败也让返回流报错", async () => {
			const file = await addStoredFile({ name: "broken.txt" }, "payload");
			const brokenModule = createObjectModule({
				db,
				storage: createBrokenStorage({ get: true }),
			});
			const outcome = await readZipOutcome(
				await brokenModule.packZip({ roots: [{ id: file.id }] }),
			);
			expect(isObjectError(outcome.error)).toBe(true);
			expect((outcome.error as { code: string }).code).toBe(
				"object_read_failed",
			);
		});

		it("shouldContinue：含目录条的每个条目边界调用；返回 false 时流以 pack_aborted 报错且不产出完整 ZIP", async () => {
			const folder = await insertNode({ type: "folder", name: "Root" });
			await addStoredFile({ parentId: folder.id, name: "a.txt" }, "a-content");
			await addStoredFile({ parentId: folder.id, name: "b.txt" }, "b-content");
			let calls = 0;
			const progress: { processed: number; total: number; path: string }[] = [];
			const outcome = await readZipOutcome(
				await module.packZip({
					roots: [{ id: folder.id, name: "Root", includeDirectoryEntry: true }],
					shouldContinue: () => {
						calls += 1;
						return calls <= 2;
					},
					onProgress: (event) => {
						progress.push(event);
					},
				}),
			);
			// 边界：目录条、a.txt、b.txt 各一次；b.txt 前中止。
			expect(calls).toBe(3);
			expect(isObjectError(outcome.error)).toBe(true);
			expect((outcome.error as { code: string }).code).toBe("pack_aborted");
			expect(progress).toEqual([
				{ processed: 1, total: 2, path: "Root/a.txt" },
			]);
			const parsed = await unzipper.Open.buffer(outcome.buffer).catch(
				() => null,
			);
			if (parsed) {
				expect(parsed.files.map((file) => file.path)).not.toContain(
					"Root/b.txt",
				);
			}

			// 首个边界即返回 false：不写任何条目、不调用 onProgress。
			let firstCalls = 0;
			const firstProgress: unknown[] = [];
			const firstOutcome = await readZipOutcome(
				await module.packZip({
					roots: [{ id: folder.id, name: "Root", includeDirectoryEntry: true }],
					shouldContinue: () => {
						firstCalls += 1;
						return false;
					},
					onProgress: (event) => {
						firstProgress.push(event);
					},
				}),
			);
			expect(firstCalls).toBe(1);
			expect(isObjectError(firstOutcome.error)).toBe(true);
			expect((firstOutcome.error as { code: string }).code).toBe(
				"pack_aborted",
			);
			expect(firstProgress).toEqual([]);
		});

		it("重复根与重复条目保持旧行为：不跨根去重", async () => {
			const folder = await insertNode({ type: "folder", name: "Dup" });
			await addStoredFile({ parentId: folder.id, name: "a.txt" }, "a-content");
			const rootFile = await addStoredFile(
				{ name: "solo.txt" },
				"solo-content",
			);
			const entries = await readZipEntries(
				await module.packZip({
					roots: [
						{ id: folder.id, name: "Dup", includeDirectoryEntry: true },
						{ id: folder.id, name: "Dup", includeDirectoryEntry: true },
					],
				}),
			);
			expect(entries).toEqual([
				{ path: "Dup/", content: "" },
				{ path: "Dup/", content: "" },
				{ path: "Dup/a.txt", content: "a-content" },
				{ path: "Dup/a.txt", content: "a-content" },
			]);
			const fileEntries = await readZipEntries(
				await module.packZip({
					roots: [
						{ id: rootFile.id, name: "first.txt" },
						{ id: rootFile.id, name: "second.txt" },
					],
				}),
			);
			expect(fileEntries).toEqual([
				{ path: "first.txt", content: "solo-content" },
				{ path: "second.txt", content: "solo-content" },
			]);
		});
	});
});
