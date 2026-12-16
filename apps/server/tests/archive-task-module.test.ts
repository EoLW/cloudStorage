import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { deflateRawSync } from "node:zlib";

import {
	type ArchiveTaskModule,
	createArchiveTaskModule,
} from "@cloudstorage/api/archives";
import type { StorageService } from "@cloudstorage/api/context";
import {
	type ArchiveTaskRow,
	and,
	archiveTasks,
	createDb,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	inArray,
	isNull,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
	syncTasks,
	user,
} from "@cloudstorage/db";
import type {
	ByteSource,
	GetObjectResult,
	ObjectRange,
	ObjectStat,
	StorageAdapter,
} from "@cloudstorage/storage";
import { ZipArchive } from "archiver";
import unzipper, { type Entry } from "unzipper";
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
	type MemoryQueuePort,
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
	throw new Error("未配置 DATABASE_URL，无法运行归档任务模块测试");
}

function createFakeClock(startIso: string) {
	let current = new Date(startIso);
	return {
		now: () => new Date(current),
		advance(milliseconds: number) {
			current = new Date(current.getTime() + milliseconds);
		},
	};
}

type PutOptions = {
	contentType?: string | null;
	contentLength?: number | null;
};

function wrapStorage(
	base: MemoryStorageService,
	hooks: {
		getObject?: (
			key: string,
			range: ObjectRange | undefined,
			inner: StorageAdapter,
		) => Promise<GetObjectResult>;
		putObject?: (
			key: string,
			body: ByteSource,
			options: PutOptions | undefined,
			inner: StorageAdapter,
		) => Promise<{ etag?: string }>;
		statObject?: (
			key: string,
			inner: StorageAdapter,
		) => Promise<ObjectStat | null>;
	},
): StorageService {
	return {
		...base,
		adapterFor(connection) {
			const inner = base.adapterFor(connection);
			return {
				type: inner.type,
				basePath: inner.basePath,
				getObject: (key, range) =>
					hooks.getObject
						? hooks.getObject(key, range, inner)
						: inner.getObject(key, range),
				putObject: (key, body, options) =>
					hooks.putObject
						? hooks.putObject(key, body, options, inner)
						: inner.putObject(key, body, options),
				statObject: (key) =>
					hooks.statObject
						? hooks.statObject(key, inner)
						: inner.statObject(key),
				deleteObject: (key) => inner.deleteObject(key),
				copyObject: (sourceKey, destinationKey) =>
					inner.copyObject(sourceKey, destinationKey),
				listObjects: (prefix) => inner.listObjects(prefix),
				createMultipart: (key, contentType) =>
					inner.createMultipart(key, contentType),
				presignUploadPart: (key, uploadId, partNumber, expiresInSeconds) =>
					inner.presignUploadPart(key, uploadId, partNumber, expiresInSeconds),
				completeMultipart: (key, uploadId, parts) =>
					inner.completeMultipart(key, uploadId, parts),
				abortMultipart: (key, uploadId) => inner.abortMultipart(key, uploadId),
				test: () => inner.test(),
			};
		},
	};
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

describe("archive task module", () => {
	let db: Database;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let testUserId: string;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let tempRootDir: string;
	let rootId: string;
	let clock: ReturnType<typeof createFakeClock>;
	let module: ArchiveTaskModule;
	const trackedSyncTaskIds = new Set<string>();

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		testUserId = `usr_arcmodule_${randomUUID().replace(/-/g, "")}`;
		const now = new Date();
		await db.insert(user).values({
			id: testUserId,
			name: "Archive Module Admin",
			email: `${testUserId}@example.test`,
			emailVerified: true,
			username: testUserId,
			displayUsername: testUserId,
			role: "founder",
			mustChangePassword: false,
			disabled: false,
			createdAt: now,
			updatedAt: now,
		});

		const existing = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existing[0]) {
			defaultConnection = existing[0];
		} else {
			const id = `conn_arcmodule_${randomUUID().replace(/-/g, "")}`;
			const inserted = await db
				.insert(storageConnections)
				.values({
					id,
					name: "归档模块测试默认连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			const row = inserted[0];
			if (!row) throw new Error("创建测试默认存储连接失败");
			defaultConnection = row;
			createdDefaultConnection = true;
		}
	});

	afterAll(async () => {
		await db.delete(archiveTasks).where(eq(archiveTasks.userId, testUserId));
		await db.delete(user).where(eq(user.id, testUserId));
		if (createdDefaultConnection && defaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		trackedSyncTaskIds.clear();
		tempRootDir = await mkdtemp(join(tmpdir(), "cloudstorage-arcmodule-"));
		storage = createMemoryStorageService(tempRootDir);
		queue = createMemoryQueuePort();
		clock = createFakeClock("2026-02-03T04:05:06.000Z");
		module = createArchiveTaskModule({
			db,
			storage,
			queue,
			now: clock.now,
		});
		rootId = `node_arcroot_${randomUUID().replace(/-/g, "")}`;
		const now = clock.now();
		await db.insert(driveNodes).values({
			id: rootId,
			parentId: null,
			parentKey: "root",
			name: `__archive_module_${rootId}__`,
			nameNormalized: `__archive_module_${rootId}__`,
			type: "folder",
			size: 0,
			createdAt: now,
			updatedAt: now,
		});
	});

	afterEach(async () => {
		await db.delete(archiveTasks).where(eq(archiveTasks.userId, testUserId));
		if (trackedSyncTaskIds.size > 0) {
			await db
				.delete(syncTasks)
				.where(inArray(syncTasks.id, [...trackedSyncTaskIds]));
			trackedSyncTaskIds.clear();
		}
		const allIds = await collectSubtreeIds(db, [rootId]);
		await db
			.delete(objectPlacements)
			.where(inArray(objectPlacements.nodeId, allIds));
		await db.delete(driveNodes).where(inArray(driveNodes.id, allIds));
		await rm(tempRootDir, { recursive: true, force: true }).catch(
			() => undefined,
		);
	});

	async function insertNode(
		input: {
			parentId?: string | null;
			name?: string;
			type?: "file" | "folder";
			deletedAt?: Date | null;
			size?: number;
			mimeType?: string | null;
		} = {},
	): Promise<DriveNodeRow> {
		const id = `node_arc_${randomUUID().replace(/-/g, "")}`;
		const name = input.name ?? `item-${randomUUID().slice(0, 8)}.txt`;
		const parentId = input.parentId === undefined ? rootId : input.parentId;
		const now = clock.now();
		const [row] = await db
			.insert(driveNodes)
			.values({
				id,
				parentId,
				parentKey: parentId ?? "root",
				name,
				nameNormalized: name.trim().toLowerCase(),
				type: input.type ?? "file",
				size: input.size ?? 0,
				mimeType: input.mimeType ?? null,
				deletedAt: input.deletedAt ?? null,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!row) throw new Error("创建测试节点失败");
		return row;
	}

	async function storeObject(
		node: DriveNodeRow,
		content: string | Buffer,
		objectKey = `obj_${randomUUID().replace(/-/g, "")}`,
	) {
		const data = Buffer.isBuffer(content)
			? content
			: Buffer.from(content, "utf8");
		await storage.adapterFor(defaultConnection).putObject(objectKey, data, {
			contentType: node.mimeType,
			contentLength: data.length,
		});
		const now = clock.now();
		await db.insert(objectPlacements).values({
			id: `plc_arc_${randomUUID().replace(/-/g, "")}`,
			nodeId: node.id,
			connectionId: defaultConnection.id,
			objectKey,
			size: data.length,
			checksum: null,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});
		return { objectKey, size: data.length };
	}

	async function createStoredFile(
		name: string,
		content: string,
		parentId: string | null = rootId,
	): Promise<DriveNodeRow> {
		const node = await insertNode({
			parentId,
			name,
			type: "file",
			mimeType: "text/plain",
			size: Buffer.byteLength(content),
		});
		await storeObject(node, content);
		return node;
	}

	async function insertArchiveTask(
		input: {
			id?: string;
			userId?: string;
			type?: string;
			status?: string;
			progress?: number;
			name?: string;
			nodeIds?: string[] | null;
			sourceNodeId?: string | null;
			parentId?: string | null;
			resultNodeId?: string | null;
			error?: string | null;
			finishedAt?: Date | null;
			createdAt?: Date;
			updatedAt?: Date;
		} = {},
	): Promise<ArchiveTaskRow> {
		const id = input.id ?? `arc_${randomUUID().replace(/-/g, "")}`;
		const at = clock.now();
		const [row] = await db
			.insert(archiveTasks)
			.values({
				id,
				userId: input.userId ?? testUserId,
				type: input.type ?? "zip",
				status: input.status ?? "queued",
				progress: input.progress ?? 0,
				name: input.name ?? "bundle.zip",
				nodeIds: input.nodeIds ?? null,
				sourceNodeId: input.sourceNodeId ?? null,
				parentId: input.parentId === undefined ? rootId : input.parentId,
				resultNodeId: input.resultNodeId ?? null,
				error: input.error ?? null,
				finishedAt: input.finishedAt ?? null,
				createdAt: input.createdAt ?? at,
				updatedAt: input.updatedAt ?? at,
			})
			.returning();
		if (!row) throw new Error("创建测试归档任务失败");
		return row;
	}

	async function taskRow(taskId: string): Promise<ArchiveTaskRow> {
		const rows = await db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.id, taskId))
			.limit(1);
		const row = rows[0];
		if (!row) throw new Error("archive task row missing");
		return row;
	}

	async function insertSyncTask(status: string, userId?: string) {
		const id = `sync_arc_${randomUUID().replace(/-/g, "")}`;
		trackedSyncTaskIds.add(id);
		const at = clock.now();
		await db.insert(syncTasks).values({
			id,
			sourceConnectionId: defaultConnection.id,
			targetConnectionId: defaultConnection.id,
			status,
			total: 0,
			completed: 0,
			failed: 0,
			conflicts: 0,
			progress: 0,
			createdById: userId ?? null,
			createdAt: at,
			updatedAt: at,
		});
		return id;
	}

	async function userTaskRows(): Promise<ArchiveTaskRow[]> {
		return db
			.select()
			.from(archiveTasks)
			.where(eq(archiveTasks.userId, testUserId));
	}

	async function readZipEntries(
		buffer: Buffer,
	): Promise<{ path: string; content: string }[]> {
		const directory = await unzipper.Open.buffer(buffer);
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

	/** 活跃放置指向一个不存在的对象：用于触发打包读取失败（业务失败）。 */
	async function createDanglingFile(name: string): Promise<DriveNodeRow> {
		const node = await insertNode({
			name,
			type: "file",
			mimeType: "text/plain",
			size: 5,
		});
		const now = clock.now();
		await db.insert(objectPlacements).values({
			id: `plc_arc_${randomUUID().replace(/-/g, "")}`,
			nodeId: node.id,
			connectionId: defaultConnection.id,
			objectKey: `missing_${randomUUID().replace(/-/g, "")}`,
			size: 5,
			checksum: null,
			status: "active",
			createdAt: now,
			updatedAt: now,
		});
		return node;
	}

	async function resultNodeNamed(name: string): Promise<DriveNodeRow | null> {
		const rows = await db
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.parentId, rootId));
		return rows.find((row) => row.name === name) ?? null;
	}

	async function childrenOf(parentId: string): Promise<DriveNodeRow[]> {
		return db
			.select()
			.from(driveNodes)
			.where(
				and(eq(driveNodes.parentId, parentId), isNull(driveNodes.deletedAt)),
			);
	}

	async function childNamed(
		parentId: string,
		name: string,
	): Promise<DriveNodeRow | null> {
		const rows = await childrenOf(parentId);
		return rows.find((row) => row.name === name) ?? null;
	}

	async function activePlacementsOf(nodeId: string) {
		return db
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, nodeId),
					eq(objectPlacements.status, "active"),
				),
			);
	}

	async function createStoredZip(
		name: string,
		bytes: Buffer,
		parentId: string | null = rootId,
	): Promise<DriveNodeRow> {
		const node = await insertNode({
			parentId,
			name,
			type: "file",
			mimeType: "application/zip",
			size: bytes.length,
		});
		await storeObject(node, bytes);
		return node;
	}

	/** 构造真实 ZIP 字节：archiver 用于正常条目、目录、符号链接与压缩比场景。 */
	async function buildZip(
		entries: {
			name: string;
			content?: Buffer | string;
			type?: "file" | "directory" | "symlink";
			target?: string;
		}[],
	): Promise<Buffer> {
		const archive = new ZipArchive({ zlib: { level: 6 } });
		const chunks: Buffer[] = [];
		archive.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});
		const done = new Promise<void>((resolveDone, rejectDone) => {
			archive.on("end", () => resolveDone());
			archive.on("error", rejectDone);
		});
		for (const entry of entries) {
			if (entry.type === "directory") {
				archive.append(Buffer.alloc(0), { name: entry.name });
			} else if (entry.type === "symlink") {
				archive.symlink(entry.name, entry.target ?? "");
			} else {
				archive.append(
					Buffer.isBuffer(entry.content)
						? entry.content
						: Buffer.from(entry.content ?? "", "utf8"),
					{ name: entry.name },
				);
			}
		}
		await archive.finalize();
		await done;
		return Buffer.concat(chunks);
	}

	function crc32(buffer: Buffer): number {
		let crc = 0xffffffff;
		for (const byte of buffer) {
			crc ^= byte;
			for (let bit = 0; bit < 8; bit += 1) {
				crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
			}
		}
		return (crc ^ 0xffffffff) >>> 0;
	}

	/**
	 * 手工构造 store 方式 ZIP 字节：archiver 会清洗 ../ 与绝对路径，zip-slip 用例需要原始条目名。
	 */
	function buildRawZip(
		entries: {
			name: string;
			content?: Buffer | string;
			method?: 0 | 8;
			/** ZIP64 本地头声明超大未压缩大小：用于触发解压总量上限，不真正写入海量数据。 */
			zip64UncompressedSize?: number;
		}[],
	): Buffer {
		const locals: Buffer[] = [];
		const centrals: Buffer[] = [];
		let offset = 0;
		for (const entry of entries) {
			const name = Buffer.from(entry.name, "utf8");
			const data = Buffer.isBuffer(entry.content)
				? entry.content
				: Buffer.from(entry.content ?? "", "utf8");
			const method = entry.method ?? 0;
			// store 直接用原数据；deflate 用 raw deflate，并把真实大小写进本地头（无 data descriptor）。
			const payload = method === 8 ? deflateRawSync(data) : data;
			const checksum = crc32(data);
			const extra =
				entry.zip64UncompressedSize !== undefined
					? (() => {
							const header = Buffer.alloc(12);
							header.writeUInt16LE(0x0001, 0);
							header.writeUInt16LE(8, 2);
							header.writeBigUInt64LE(
								BigInt(entry.zip64UncompressedSize ?? 0),
								4,
							);
							return header;
						})()
					: Buffer.alloc(0);
			const declaredUncompressed =
				entry.zip64UncompressedSize !== undefined ? 0xffffffff : data.length;
			const local = Buffer.alloc(30);
			local.writeUInt32LE(0x04034b50, 0);
			local.writeUInt16LE(20, 4);
			local.writeUInt16LE(0x0800, 6);
			local.writeUInt16LE(method, 8);
			local.writeUInt16LE(0, 10);
			local.writeUInt16LE(0, 12);
			local.writeUInt32LE(checksum, 14);
			local.writeUInt32LE(payload.length, 18);
			local.writeUInt32LE(declaredUncompressed, 22);
			local.writeUInt16LE(name.length, 26);
			local.writeUInt16LE(extra.length, 28);
			locals.push(local, name, extra, payload);
			const central = Buffer.alloc(46);
			central.writeUInt32LE(0x02014b50, 0);
			central.writeUInt16LE(0x031e, 4);
			central.writeUInt16LE(20, 6);
			central.writeUInt16LE(0x0800, 8);
			central.writeUInt16LE(method, 10);
			central.writeUInt16LE(0, 12);
			central.writeUInt16LE(0, 14);
			central.writeUInt32LE(checksum, 16);
			central.writeUInt32LE(payload.length, 20);
			central.writeUInt32LE(declaredUncompressed, 24);
			central.writeUInt16LE(name.length, 28);
			central.writeUInt16LE(extra.length, 30);
			central.writeUInt16LE(0, 32);
			central.writeUInt16LE(0, 34);
			central.writeUInt16LE(0, 36);
			central.writeUInt32LE(0, 38);
			central.writeUInt32LE(offset, 42);
			centrals.push(central, name, extra);
			offset += local.length + name.length + extra.length + payload.length;
		}
		const directory = Buffer.concat(centrals);
		const eocd = Buffer.alloc(22);
		eocd.writeUInt32LE(0x06054b50, 0);
		eocd.writeUInt16LE(0, 4);
		eocd.writeUInt16LE(0, 6);
		eocd.writeUInt16LE(entries.length, 8);
		eocd.writeUInt16LE(entries.length, 10);
		eocd.writeUInt32LE(directory.length, 12);
		eocd.writeUInt32LE(offset, 16);
		eocd.writeUInt16LE(0, 20);
		return Buffer.concat([...locals, directory, eocd]);
	}

	function makeFakeEntry(input: {
		path: string;
		type: "File" | "Directory" | "SymbolicLink";
		content?: string;
	}): Entry {
		const entry = new PassThrough();
		const payload = input.content ?? "";
		const fake = entry as PassThrough & {
			autodrain: () => PassThrough & { promise: () => Promise<void> };
			path: string;
			type: string;
			vars: Entry["vars"];
			extra: Entry["extra"];
			props: Entry["props"];
		};
		fake.path = input.path;
		fake.type = input.type;
		fake.vars = {
			compressedSize: Buffer.byteLength(payload),
			uncompressedSize: Buffer.byteLength(payload),
		} as unknown as Entry["vars"];
		fake.autodrain = () => {
			const draining = entry.pipe(new PassThrough()) as PassThrough & {
				promise: () => Promise<void>;
			};
			draining.promise = async () => undefined;
			return draining;
		};
		entry.end(input.type === "File" ? Buffer.from(payload, "utf8") : undefined);
		return fake as unknown as Entry;
	}

	function createFakeParseStream(entries: Entry[]): Duplex {
		let index = 0;
		return new Duplex({
			objectMode: true,
			read() {
				if (index < entries.length) {
					this.push(entries[index]);
					index += 1;
				} else {
					this.push(null);
				}
			},
			write(_chunk, _encoding, callback) {
				callback();
			},
		});
	}

	describe("创建归档任务", () => {
		it("创建 ZIP 任务：默认名、父目录取首个节点、入队载荷与 jobId 与返回行", async () => {
			const first = await createStoredFile("a.txt", "alpha");
			const second = await createStoredFile("b.txt", "beta");

			const task = await module.createZip({
				userId: testUserId,
				nodeIds: [first.id, second.id],
			});

			const expectedName = `archive-${clock.now().getTime()}.zip`;
			expect(task.id).toMatch(/^[0-9a-f]{32}$/);
			expect(task).toMatchObject({
				userId: testUserId,
				type: "zip",
				status: "queued",
				progress: 0,
				name: expectedName,
				nodeIds: [first.id, second.id],
				parentId: rootId,
				resultNodeId: null,
				error: null,
				finishedAt: null,
			});
			expect(task.createdAt.toISOString()).toBe(clock.now().toISOString());
			expect(task.updatedAt.toISOString()).toBe(clock.now().toISOString());

			expect(queue.jobs).toEqual([
				{
					name: "archive.zip",
					payload: { taskId: task.id },
					options: { jobId: `archive_${task.id}` },
				},
			]);
			expect(await taskRow(task.id)).toMatchObject({
				status: "queued",
				name: expectedName,
				progress: 0,
			});
		});

		it("创建 ZIP 任务：自定义名 trim 后补 .zip，已带后缀保持不变", async () => {
			const file = await createStoredFile("a.txt", "alpha");

			const spaced = await module.createZip({
				userId: testUserId,
				nodeIds: [file.id],
				name: "  报告  ",
			});
			const upper = await module.createZip({
				userId: testUserId,
				nodeIds: [file.id],
				name: "custom.ZIP",
			});
			const plain = await module.createZip({
				userId: testUserId,
				nodeIds: [file.id],
				name: "plain.zip",
			});

			expect(spaced.name).toBe("报告.zip");
			expect(upper.name).toBe("custom.ZIP");
			expect(plain.name).toBe("plain.zip");
			expect(queue.jobs.map((job) => job.name)).toEqual([
				"archive.zip",
				"archive.zip",
				"archive.zip",
			]);
			expect(queue.jobs.map((job) => job.options?.jobId)).toEqual([
				`archive_${spaced.id}`,
				`archive_${upper.id}`,
				`archive_${plain.id}`,
			]);
		});

		it("创建 ZIP 任务：只读窗口拒绝且不写任务、不入队", async () => {
			const file = await createStoredFile("a.txt", "alpha");
			await insertSyncTask("paused");

			await expect(
				module.createZip({ userId: testUserId, nodeIds: [file.id] }),
			).rejects.toMatchObject({
				code: "read_only",
				message: "文件空间正在同步，暂时处于只读状态",
			});

			expect(await userTaskRows()).toHaveLength(0);
			expect(queue.jobs).toHaveLength(0);
		});

		it("创建 ZIP 任务：非法名称按 invalid_name 拒绝并保留校验文案", async () => {
			const file = await createStoredFile("a.txt", "alpha");

			await expect(
				module.createZip({
					userId: testUserId,
					nodeIds: [file.id],
					name: "bad/name",
				}),
			).rejects.toMatchObject({
				code: "invalid_name",
				message: "名称不能包含斜杠或空字符",
			});
			await expect(
				module.createZip({
					userId: testUserId,
					nodeIds: [file.id],
					name: "x".repeat(260),
				}),
			).rejects.toMatchObject({
				code: "invalid_name",
				message: "名称长度不能超过 255 个字符",
			});

			expect(await userTaskRows()).toHaveLength(0);
			expect(queue.jobs).toHaveLength(0);
		});

		it("创建 ZIP 任务：节点缺失或已删除按 node_not_found 拒绝", async () => {
			const valid = await createStoredFile("a.txt", "alpha");
			const deleted = await insertNode({
				name: "deleted.txt",
				deletedAt: clock.now(),
			});

			for (const nodeIds of [
				[`missing_${randomUUID()}`],
				[deleted.id],
				[valid.id, `missing_${randomUUID()}`],
			]) {
				await expect(
					module.createZip({ userId: testUserId, nodeIds }),
				).rejects.toMatchObject({
					code: "node_not_found",
					message: "文件或文件夹不存在",
				});
			}

			expect(await userTaskRows()).toHaveLength(0);
			expect(queue.jobs).toHaveLength(0);
		});

		it("创建 ZIP 任务：入队失败把任务记为失败并抛 queue_unavailable", async () => {
			const file = await createStoredFile("a.txt", "alpha");
			queue.failNext();

			await expect(
				module.createZip({
					userId: testUserId,
					nodeIds: [file.id],
					name: "queue-fail.zip",
				}),
			).rejects.toMatchObject({
				code: "queue_unavailable",
				message: "后台任务队列不可用，请检查 Redis 配置",
			});

			const rows = await userTaskRows();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				type: "zip",
				name: "queue-fail.zip",
				status: "failed",
				progress: 0,
				error: "后台任务队列不可用",
			});
			expect(rows[0]?.finishedAt?.toISOString()).toBe(
				clock.now().toISOString(),
			);
			expect(rows[0]?.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(queue.jobs).toHaveLength(0);
		});

		it("创建解压归档：名称取源 ZIP 去后缀、载荷与 jobId 与返回行", async () => {
			const zipFile = await insertNode({ name: "data.zip", type: "file" });
			const bareZip = await insertNode({ name: ".zip", type: "file" });

			const task = await module.createExtract({
				userId: testUserId,
				nodeId: zipFile.id,
			});
			expect(task.id).toMatch(/^[0-9a-f]{32}$/);
			expect(task).toMatchObject({
				userId: testUserId,
				type: "extract",
				status: "queued",
				progress: 0,
				name: "data",
				sourceNodeId: zipFile.id,
				parentId: rootId,
				nodeIds: null,
				resultNodeId: null,
				error: null,
				finishedAt: null,
			});
			expect(task.createdAt.toISOString()).toBe(clock.now().toISOString());
			expect(task.updatedAt.toISOString()).toBe(clock.now().toISOString());

			expect(queue.jobs).toEqual([
				{
					name: "archive.extract",
					payload: { taskId: task.id },
					options: { jobId: `extract_${task.id}` },
				},
			]);

			const fallback = await module.createExtract({
				userId: testUserId,
				nodeId: bareZip.id,
			});
			expect(fallback.name).toBe(`extract-${clock.now().getTime()}`);
			expect(queue.jobs[1]).toEqual({
				name: "archive.extract",
				payload: { taskId: fallback.id },
				options: { jobId: `extract_${fallback.id}` },
			});
		});

		it("创建解压归档：非 ZIP 或文件夹按 invalid_source 拒绝，缺失/已删除按 node_not_found 拒绝，只读拒绝", async () => {
			const textFile = await insertNode({ name: "note.txt", type: "file" });
			const folder = await insertNode({ name: "folder.zip", type: "folder" });
			const deletedZip = await insertNode({
				name: "deleted.zip",
				type: "file",
				deletedAt: clock.now(),
			});
			const zipFile = await insertNode({ name: "ok.zip", type: "file" });

			await expect(
				module.createExtract({ userId: testUserId, nodeId: textFile.id }),
			).rejects.toMatchObject({
				code: "invalid_source",
				message: "只能解压 ZIP 文件",
			});
			await expect(
				module.createExtract({ userId: testUserId, nodeId: folder.id }),
			).rejects.toMatchObject({
				code: "invalid_source",
				message: "只能解压 ZIP 文件",
			});
			await expect(
				module.createExtract({
					userId: testUserId,
					nodeId: `missing_${randomUUID()}`,
				}),
			).rejects.toMatchObject({
				code: "node_not_found",
				message: "文件或文件夹不存在",
			});
			await expect(
				module.createExtract({ userId: testUserId, nodeId: deletedZip.id }),
			).rejects.toMatchObject({
				code: "node_not_found",
				message: "文件或文件夹不存在",
			});

			await insertSyncTask("running");
			await expect(
				module.createExtract({ userId: testUserId, nodeId: zipFile.id }),
			).rejects.toMatchObject({
				code: "read_only",
				message: "文件空间正在同步，暂时处于只读状态",
			});

			expect(await userTaskRows()).toHaveLength(0);
			expect(queue.jobs).toHaveLength(0);
		});

		it("创建解压归档：入队失败把任务记为失败并抛 queue_unavailable", async () => {
			const zipFile = await insertNode({ name: "data.zip", type: "file" });
			queue.failNext();

			await expect(
				module.createExtract({ userId: testUserId, nodeId: zipFile.id }),
			).rejects.toMatchObject({
				code: "queue_unavailable",
				message: "后台任务队列不可用，请检查 Redis 配置",
			});

			const rows = await userTaskRows();
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				type: "extract",
				name: "data",
				sourceNodeId: zipFile.id,
				status: "failed",
				progress: 0,
				error: "后台任务队列不可用",
			});
			expect(rows[0]?.finishedAt?.toISOString()).toBe(
				clock.now().toISOString(),
			);
			expect(rows[0]?.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(queue.jobs).toHaveLength(0);
		});
	});

	describe("取消与重试", () => {
		const PAST = new Date("2026-01-01T00:00:00.000Z");

		it("取消 queued/running 任务：条件更新为 cancelled 并记录取消信息，返回更新行", async () => {
			for (const status of ["queued", "running"]) {
				const task = await insertArchiveTask({
					status,
					error: status === "running" ? "执行中的旧错误" : null,
				});

				const cancelled = await module.cancel({
					taskId: task.id,
					userId: testUserId,
				});

				expect(cancelled).toMatchObject({
					id: task.id,
					status: "cancelled",
					error: "用户已取消",
				});
				expect(cancelled.finishedAt?.toISOString()).toBe(
					clock.now().toISOString(),
				);
				expect(cancelled.updatedAt.toISOString()).toBe(
					clock.now().toISOString(),
				);
				const row = await taskRow(task.id);
				expect(row.status).toBe("cancelled");
				expect(row.error).toBe("用户已取消");
				expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			}
			expect(queue.jobs).toHaveLength(0);
		});

		it("取消终态任务按 status_not_allowed 拒绝且不覆盖终态", async () => {
			const cases = [
				{ status: "completed", error: null },
				{ status: "failed", error: "源对象读取失败" },
				{ status: "cancelled", error: "用户已取消" },
			];
			for (const item of cases) {
				const task = await insertArchiveTask({
					status: item.status,
					error: item.error,
					progress: 100,
					finishedAt: PAST,
					createdAt: PAST,
					updatedAt: PAST,
				});

				await expect(
					module.cancel({ taskId: task.id, userId: testUserId }),
				).rejects.toMatchObject({
					code: "status_not_allowed",
					message: "任务已结束，不能取消",
				});

				const row = await taskRow(task.id);
				expect(row.status).toBe(item.status);
				expect(row.error).toBe(item.error);
				expect(row.progress).toBe(100);
				expect(row.finishedAt?.toISOString()).toBe(PAST.toISOString());
				expect(row.updatedAt.toISOString()).toBe(PAST.toISOString());
			}
			expect(queue.jobs).toHaveLength(0);
		});

		it("取消任务的所有权：不存在或不属于当前用户按 task_not_found 拒绝", async () => {
			await expect(
				module.cancel({
					taskId: `arc_missing_${randomUUID()}`,
					userId: testUserId,
				}),
			).rejects.toMatchObject({
				code: "task_not_found",
				message: "任务不存在",
			});

			const task = await insertArchiveTask({ status: "queued" });
			await expect(
				module.cancel({ taskId: task.id, userId: "usr_other" }),
			).rejects.toMatchObject({
				code: "task_not_found",
				message: "任务不存在",
			});
			expect((await taskRow(task.id)).status).toBe("queued");
		});

		it("并发取消只有一个成功，另一个按终态拒绝", async () => {
			const task = await insertArchiveTask({ status: "queued" });

			const results = await Promise.allSettled([
				module.cancel({ taskId: task.id, userId: testUserId }),
				module.cancel({ taskId: task.id, userId: testUserId }),
			]);

			const fulfilled = results.filter((item) => item.status === "fulfilled");
			const rejected = results.filter((item) => item.status === "rejected");
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			const reason = (rejected[0] as PromiseRejectedResult).reason;
			expect(reason).toMatchObject({
				code: "status_not_allowed",
				message: "任务已结束，不能取消",
			});

			const row = await taskRow(task.id);
			expect(row.status).toBe("cancelled");
			expect(row.error).toBe("用户已取消");
			expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
		});

		it("重试 failed/cancelled 任务：重置为 queued、清空错误与完成时间，并按类型入队唯一 jobId", async () => {
			const failedZip = await insertArchiveTask({
				status: "failed",
				progress: 37,
				error: "旧失败原因",
				finishedAt: PAST,
				createdAt: PAST,
				updatedAt: PAST,
			});
			const firstMs = clock.now().getTime();
			const retriedZip = await module.retry({
				taskId: failedZip.id,
				userId: testUserId,
			});
			expect(retriedZip).toMatchObject({
				id: failedZip.id,
				status: "queued",
				progress: 0,
				error: null,
				finishedAt: null,
			});
			expect(retriedZip.createdAt.toISOString()).toBe(PAST.toISOString());
			expect(retriedZip.updatedAt.toISOString()).toBe(
				clock.now().toISOString(),
			);
			expect(await taskRow(failedZip.id)).toMatchObject({
				status: "queued",
				progress: 0,
				error: null,
				finishedAt: null,
			});

			clock.advance(5000);
			const secondMs = clock.now().getTime();
			const cancelledZip = await insertArchiveTask({
				status: "cancelled",
				progress: 60,
				error: "用户已取消",
				finishedAt: PAST,
				createdAt: PAST,
				updatedAt: PAST,
			});
			const retriedCancelled = await module.retry({
				taskId: cancelledZip.id,
				userId: testUserId,
			});
			expect(retriedCancelled).toMatchObject({
				status: "queued",
				progress: 0,
				error: null,
				finishedAt: null,
			});
			expect(retriedCancelled.updatedAt.toISOString()).toBe(
				clock.now().toISOString(),
			);

			clock.advance(5000);
			const thirdMs = clock.now().getTime();
			const failedExtract = await insertArchiveTask({
				type: "extract",
				status: "failed",
				name: "data",
				error: "解压失败",
				finishedAt: PAST,
				createdAt: PAST,
				updatedAt: PAST,
			});
			const retriedExtract = await module.retry({
				taskId: failedExtract.id,
				userId: testUserId,
			});
			expect(retriedExtract).toMatchObject({
				status: "queued",
				progress: 0,
				error: null,
				finishedAt: null,
			});

			expect(queue.jobs).toEqual([
				{
					name: "archive.zip",
					payload: { taskId: failedZip.id },
					options: { jobId: `zip_${failedZip.id}_${firstMs}` },
				},
				{
					name: "archive.zip",
					payload: { taskId: cancelledZip.id },
					options: { jobId: `zip_${cancelledZip.id}_${secondMs}` },
				},
				{
					name: "archive.extract",
					payload: { taskId: failedExtract.id },
					options: {
						jobId: `extract_${failedExtract.id}_${thirdMs}`,
					},
				},
			]);
		});

		it("重试规则：非 failed/cancelled 状态按 status_not_allowed 拒绝且不改变任务、不入队", async () => {
			for (const status of ["queued", "running", "completed"]) {
				const task = await insertArchiveTask({
					status,
					progress: 40,
					error: null,
					createdAt: PAST,
					updatedAt: PAST,
				});

				await expect(
					module.retry({ taskId: task.id, userId: testUserId }),
				).rejects.toMatchObject({
					code: "status_not_allowed",
					message: "只有失败或已取消的任务可以重试",
				});

				const row = await taskRow(task.id);
				expect(row.status).toBe(status);
				expect(row.progress).toBe(40);
				expect(row.updatedAt.toISOString()).toBe(PAST.toISOString());
			}
			expect(queue.jobs).toHaveLength(0);
		});

		it("重试所有权：不存在或不属于当前用户按 task_not_found 拒绝", async () => {
			await expect(
				module.retry({
					taskId: `arc_missing_${randomUUID()}`,
					userId: testUserId,
				}),
			).rejects.toMatchObject({
				code: "task_not_found",
				message: "任务不存在",
			});

			const task = await insertArchiveTask({
				status: "failed",
				error: "旧失败原因",
				finishedAt: PAST,
			});
			await expect(
				module.retry({ taskId: task.id, userId: "usr_other" }),
			).rejects.toMatchObject({
				code: "task_not_found",
				message: "任务不存在",
			});
			const row = await taskRow(task.id);
			expect(row.status).toBe("failed");
			expect(row.error).toBe("旧失败原因");
			expect(queue.jobs).toHaveLength(0);
		});

		it("重试入队失败把任务记为失败并抛 queue_unavailable", async () => {
			const task = await insertArchiveTask({
				status: "failed",
				progress: 37,
				error: "旧失败原因",
				finishedAt: PAST,
				createdAt: PAST,
				updatedAt: PAST,
			});
			queue.failNext();

			await expect(
				module.retry({ taskId: task.id, userId: testUserId }),
			).rejects.toMatchObject({
				code: "queue_unavailable",
				message: "后台任务队列不可用，请检查 Redis 配置",
			});

			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "failed",
				progress: 0,
				error: "后台任务队列不可用",
			});
			expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(row.updatedAt.toISOString()).toBe(clock.now().toISOString());
			expect(queue.jobs).toHaveLength(0);
		});

		it("并发重试只有一个成功，另一个按状态拒绝", async () => {
			const task = await insertArchiveTask({
				status: "failed",
				error: "旧失败原因",
				finishedAt: PAST,
			});
			const ms = clock.now().getTime();

			const results = await Promise.allSettled([
				module.retry({ taskId: task.id, userId: testUserId }),
				module.retry({ taskId: task.id, userId: testUserId }),
			]);

			const fulfilled = results.filter((item) => item.status === "fulfilled");
			const rejected = results.filter((item) => item.status === "rejected");
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			const reason = (rejected[0] as PromiseRejectedResult).reason;
			expect(reason).toMatchObject({
				code: "status_not_allowed",
				message: "只有失败或已取消的任务可以重试",
			});
			expect((await taskRow(task.id)).status).toBe("queued");
			expect(queue.jobs).toEqual([
				{
					name: "archive.zip",
					payload: { taskId: task.id },
					options: { jobId: `zip_${task.id}_${ms}` },
				},
			]);
		});
	});

	describe("执行 ZIP 任务", () => {
		it("执行 ZIP 任务：打包、进度写回、上传默认连接并提交结果节点", async () => {
			const bundle = await insertNode({ name: "bundle", type: "folder" });
			const nested = await insertNode({
				name: "nested",
				type: "folder",
				parentId: bundle.id,
			});
			await createStoredFile("a.txt", "alpha", bundle.id);
			await createStoredFile("b.txt", "beta", nested.id);
			const task = await insertArchiveTask({
				nodeIds: [bundle.id],
				name: "bundle.zip",
				parentId: rootId,
			});

			const snapshots: { status: string; progress: number }[] = [];
			const wrapped = wrapStorage(storage, {
				getObject: async (key, range, inner) => {
					const rows = await db
						.select({
							status: archiveTasks.status,
							progress: archiveTasks.progress,
						})
						.from(archiveTasks)
						.where(eq(archiveTasks.id, task.id))
						.limit(1);
					if (rows[0]) snapshots.push(rows[0]);
					return inner.getObject(key, range);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(snapshots).toEqual([
				{ status: "running", progress: 5 },
				{ status: "running", progress: 50 },
			]);
			expect(result).toMatchObject({
				id: task.id,
				status: "completed",
				progress: 100,
				error: null,
			});
			expect(result?.resultNodeId).toBeTruthy();
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(result?.updatedAt.toISOString()).toBe(clock.now().toISOString());

			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
				resultNodeId: result?.resultNodeId,
			});

			const nodeRows = await db
				.select()
				.from(driveNodes)
				.where(eq(driveNodes.id, String(result?.resultNodeId)));
			const resultNode = nodeRows[0];
			expect(resultNode).toMatchObject({
				name: "bundle.zip",
				parentId: rootId,
				type: "file",
				mimeType: "application/zip",
				extension: "zip",
			});
			expect(resultNode?.size).toBeGreaterThan(0);
			expect(resultNode?.checksum).toBeTruthy();

			const placementRows = await db
				.select()
				.from(objectPlacements)
				.where(eq(objectPlacements.nodeId, String(result?.resultNodeId)));
			const placement = placementRows[0];
			expect(placement).toMatchObject({
				connectionId: defaultConnection.id,
				status: "active",
				size: resultNode?.size,
				checksum: resultNode?.checksum,
			});
			const zipBytes = storage.readObject(
				defaultConnection.id,
				String(placement?.objectKey),
			);
			expect(zipBytes).toBeTruthy();
			const buffer = zipBytes ?? Buffer.alloc(0);
			expect(buffer.subarray(0, 2).toString()).toBe("PK");
			expect(createHash("sha256").update(buffer).digest("hex")).toBe(
				resultNode?.checksum,
			);
			const entries = (await readZipEntries(buffer)).toSorted((a, b) =>
				a.path.localeCompare(b.path),
			);
			expect(entries).toEqual([
				{ path: "bundle/a.txt", content: "alpha" },
				{ path: "bundle/nested/b.txt", content: "beta" },
			]);
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：running 视为队列重试继续执行并完成", async () => {
			const file = await createStoredFile("retry.txt", "retry-payload");
			const task = await insertArchiveTask({
				nodeIds: [file.id],
				status: "running",
				progress: 30,
				name: "retry.zip",
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			expect(result?.resultNodeId).toBeTruthy();
			const node = await resultNodeNamed("retry.zip");
			expect(node?.id).toBe(result?.resultNodeId);
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：终态任务原样返回，不执行也不覆盖；缺失任务返回 null", async () => {
			const file = await createStoredFile("done.txt", "done-payload");
			const PAST = new Date("2026-01-01T00:00:00.000Z");
			const cases = [
				{ status: "completed", error: null, progress: 100 },
				{ status: "failed", error: "旧失败原因", progress: 42 },
				{ status: "cancelled", error: "用户已取消", progress: 17 },
			];
			for (const item of cases) {
				const task = await insertArchiveTask({
					nodeIds: [file.id],
					status: item.status,
					error: item.error,
					progress: item.progress,
					name: `terminal-${item.status}.zip`,
					finishedAt: PAST,
					createdAt: PAST,
					updatedAt: PAST,
				});

				const result = await module.execute(task.id);

				expect(result).toMatchObject({
					id: task.id,
					status: item.status,
					error: item.error,
					progress: item.progress,
					resultNodeId: null,
				});
				expect(result?.updatedAt.toISOString()).toBe(PAST.toISOString());
				expect(result?.finishedAt?.toISOString()).toBe(PAST.toISOString());
				expect(await resultNodeNamed(task.name)).toBeNull();
			}
			expect(queue.jobs).toHaveLength(0);

			await expect(
				module.execute(`arc_missing_${randomUUID()}`),
			).resolves.toBeNull();
		});

		it("执行 ZIP 任务：条目边界取消保持 cancelled，不写 failed 与 resultNodeId", async () => {
			const first = await createStoredFile("first.txt", "first");
			const second = await createStoredFile("second.txt", "second");
			const task = await insertArchiveTask({
				nodeIds: [first.id, second.id],
				name: "cancel-boundary.zip",
			});

			let getCalls = 0;
			const wrapped = wrapStorage(storage, {
				getObject: async (key, range, inner) => {
					getCalls += 1;
					if (getCalls === 1) {
						await module.cancel({
							taskId: task.id,
							userId: testUserId,
						});
					}
					return inner.getObject(key, range);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(await resultNodeNamed("cancel-boundary.zip")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：结果上传期间取消，提交前重读不创建结果节点", async () => {
			const file = await createStoredFile("upload.txt", "upload-payload");
			const task = await insertArchiveTask({
				nodeIds: [file.id],
				name: "cancel-upload.zip",
			});

			const wrapped = wrapStorage(storage, {
				putObject: async (key, body, options, inner) => {
					await module.cancel({
						taskId: task.id,
						userId: testUserId,
					});
					return inner.putObject(key, body, options);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(await resultNodeNamed("cancel-upload.zip")).toBeNull();
		});

		it("执行 ZIP 任务：源对象缺失属业务失败，记为 failed 且不抛错", async () => {
			const broken = await createDanglingFile("broken.txt");
			const task = await insertArchiveTask({
				nodeIds: [broken.id],
				name: "broken.zip",
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "failed",
				resultNodeId: null,
			});
			expect(result?.error).toContain("对象不存在");
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(result?.updatedAt.toISOString()).toBe(clock.now().toISOString());
			const row = await taskRow(task.id);
			expect(row.status).toBe("failed");
			expect(row.error).toContain("对象不存在");
			expect(await resultNodeNamed("broken.zip")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：业务失败收尾遇到并发取消时条件更新不覆盖 cancelled", async () => {
			const dangling = await createDanglingFile("cancel-fail.txt");
			const task = await insertArchiveTask({
				nodeIds: [dangling.id],
				name: "cancel-fail.zip",
			});
			const wrapped = wrapStorage(storage, {
				statObject: async (key, inner) => {
					await module.cancel({
						taskId: task.id,
						userId: testUserId,
					});
					return inner.statObject(key);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			const row = await taskRow(task.id);
			expect(row.status).toBe("cancelled");
			expect(row.error).toBe("用户已取消");
			expect(row.resultNodeId).toBeNull();
			expect(await resultNodeNamed("cancel-fail.zip")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：已删除与无放置条目跳过且不记失败，全部跳过时产出空 ZIP", async () => {
			const deleted = await insertNode({
				name: "gone.txt",
				deletedAt: clock.now(),
			});
			const orphan = await insertNode({ name: "orphan.txt" });
			const keep = await createStoredFile("keep.txt", "keep-payload");
			const mixed = await insertArchiveTask({
				nodeIds: [deleted.id, orphan.id, keep.id],
				name: "mixed.zip",
			});

			const mixedResult = await module.execute(mixed.id);

			expect(mixedResult).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			const mixedNode = await resultNodeNamed("mixed.zip");
			expect(mixedNode?.id).toBe(mixedResult?.resultNodeId);
			const mixedPlacement = (
				await db
					.select()
					.from(objectPlacements)
					.where(eq(objectPlacements.nodeId, String(mixedNode?.id)))
			)[0];
			const mixedBytes = storage.readObject(
				defaultConnection.id,
				String(mixedPlacement?.objectKey),
			);
			expect(await readZipEntries(mixedBytes ?? Buffer.alloc(0))).toEqual([
				{ path: "keep.txt", content: "keep-payload" },
			]);

			const empty = await insertArchiveTask({
				nodeIds: [deleted.id, orphan.id],
				name: "empty.zip",
			});
			const emptyResult = await module.execute(empty.id);
			expect(emptyResult).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			const emptyNode = await resultNodeNamed("empty.zip");
			expect(emptyNode?.id).toBe(emptyResult?.resultNodeId);
			const emptyPlacement = (
				await db
					.select()
					.from(objectPlacements)
					.where(eq(objectPlacements.nodeId, String(emptyNode?.id)))
			)[0];
			const emptyBytes = storage.readObject(
				defaultConnection.id,
				String(emptyPlacement?.objectKey),
			);
			expect(emptyBytes?.subarray(0, 2).toString()).toBe("PK");
			expect(await readZipEntries(emptyBytes ?? Buffer.alloc(0))).toEqual([]);
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：默认连接缺失属业务失败，记为 failed 且不抛错", async () => {
			const file = await createStoredFile("nodefault.txt", "payload");
			const task = await insertArchiveTask({
				nodeIds: [file.id],
				name: "no-default.zip",
			});
			await db
				.update(storageConnections)
				.set({ isDefault: false })
				.where(eq(storageConnections.isDefault, true));
			try {
				const result = await module.execute(task.id);
				expect(result).toMatchObject({
					status: "failed",
					error: "尚未配置默认存储连接",
					resultNodeId: null,
				});
				const row = await taskRow(task.id);
				expect(row.status).toBe("failed");
				expect(row.error).toBe("尚未配置默认存储连接");
				expect(await resultNodeNamed("no-default.zip")).toBeNull();
			} finally {
				await db
					.update(storageConnections)
					.set({ isDefault: true })
					.where(eq(storageConnections.id, defaultConnection.id));
			}
		});

		it("执行 ZIP 任务：结果对象写入失败属基础设施异常，向上抛出且任务不写成 failed", async () => {
			const file = await createStoredFile("infra.txt", "infra-payload");
			const task = await insertArchiveTask({
				nodeIds: [file.id],
				name: "infra.zip",
			});
			const wrapped = wrapStorage(storage, {
				putObject: async () => {
					throw new Error("simulated storage write failure");
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			await expect(exec.execute(task.id)).rejects.toMatchObject({
				code: "object_write_failed",
			});

			const row = await taskRow(task.id);
			expect(row.status).toBe("running");
			expect(row.error).toBeNull();
			expect(row.resultNodeId).toBeNull();
			expect(row.finishedAt).toBeNull();
			expect(row.progress).toBe(90);
			expect(await resultNodeNamed("infra.zip")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：预检阶段基础设施异常（adapterFor 抛普通 Error）向上抛出且任务不写成 failed", async () => {
			const file = await createStoredFile(
				"preflight-infra.txt",
				"preflight-infra",
			);
			const task = await insertArchiveTask({
				nodeIds: [file.id],
				name: "preflight-infra.zip",
			});
			const failingStorage: StorageService = {
				...storage,
				adapterFor() {
					throw new Error("simulated adapter init failure");
				},
			};
			const exec = createArchiveTaskModule({
				db,
				storage: failingStorage,
				queue,
				now: clock.now,
			});

			await expect(exec.execute(task.id)).rejects.toThrow(
				"simulated adapter init failure",
			);

			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "running",
				progress: 5,
				error: null,
				resultNodeId: null,
				finishedAt: null,
			});
			expect(await resultNodeNamed("preflight-infra.zip")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行 ZIP 任务：stat 适配器错误包装为 object_read_failed，按业务失败记为 failed", async () => {
			const file = await createStoredFile("stat-fail.txt", "stat-fail");
			const task = await insertArchiveTask({
				nodeIds: [file.id],
				name: "stat-fail.zip",
			});
			const wrapped = wrapStorage(storage, {
				statObject: async () => {
					throw new Error("simulated stat failure");
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "failed",
				resultNodeId: null,
			});
			expect(result?.error).toContain("对象读取失败");
			expect(result?.error).toContain("simulated stat failure");
			expect((await taskRow(task.id)).status).toBe("failed");
			expect(await resultNodeNamed("stat-fail.zip")).toBeNull();
		});
	});

	describe("执行解压归档", () => {
		it("执行解压归档：嵌套目录、根目录命名、内容/哈希/放置与完成态", async () => {
			const zip = await buildZip([
				{ name: "root.txt", content: "root-content" },
				{ name: "nested/hello.txt", content: "hello world" },
				{ name: "nested/deep/data.json", content: '{"ok":true}' },
				{ name: "emptydir/", type: "directory" },
			]);
			const source = await createStoredZip("bundle.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "bundle.zip",
				sourceNodeId: source.id,
				parentId: rootId,
			});
			const progressSnapshots: number[] = [];
			const wrapped = wrapStorage(storage, {
				putObject: async (key, body, options, inner) => {
					const rows = await db
						.select({ progress: archiveTasks.progress })
						.from(archiveTasks)
						.where(eq(archiveTasks.id, task.id))
						.limit(1);
					if (rows[0]) progressSnapshots.push(rows[0].progress);
					return inner.putObject(key, body, options);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "completed",
				progress: 100,
				error: null,
			});
			expect(result?.resultNodeId).toBeTruthy();
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(result?.updatedAt.toISOString()).toBe(clock.now().toISOString());

			// 进度范围 [5,95] 内单调递增，最终完成为 100（3 个文件条目各写一次对象）。
			expect(progressSnapshots).toHaveLength(3);
			expect(
				progressSnapshots.every((value) => value >= 5 && value <= 95),
			).toBe(true);
			for (let i = 1; i < progressSnapshots.length; i += 1) {
				expect(progressSnapshots[i] ?? 0).toBeGreaterThanOrEqual(
					progressSnapshots[i - 1] ?? 0,
				);
			}
			expect(progressSnapshots.at(-1) ?? 0).toBeGreaterThan(5);

			const rootFolder = await childNamed(rootId, "bundle");
			expect(rootFolder).toMatchObject({
				id: result?.resultNodeId,
				type: "folder",
				parentId: rootId,
			});
			const rootTxt = await childNamed(rootFolder?.id ?? "", "root.txt");
			const expectedChecksum = createHash("sha256")
				.update("root-content")
				.digest("hex");
			expect(rootTxt).toMatchObject({
				type: "file",
				mimeType: "text/plain",
				extension: "txt",
				parentId: rootFolder?.id,
				size: Buffer.byteLength("root-content"),
				checksum: expectedChecksum,
			});
			const rootPlacements = await activePlacementsOf(rootTxt?.id ?? "");
			expect(rootPlacements).toHaveLength(1);
			expect(rootPlacements[0]).toMatchObject({
				connectionId: defaultConnection.id,
				status: "active",
				size: Buffer.byteLength("root-content"),
				checksum: expectedChecksum,
			});
			expect(
				storage
					.readObject(defaultConnection.id, rootPlacements[0]?.objectKey ?? "")
					?.toString("utf8"),
			).toBe("root-content");

			const nested = await childNamed(rootFolder?.id ?? "", "nested");
			expect(nested?.type).toBe("folder");
			const hello = await childNamed(nested?.id ?? "", "hello.txt");
			expect(hello).toMatchObject({
				type: "file",
				mimeType: "text/plain",
				extension: "txt",
				size: Buffer.byteLength("hello world"),
				checksum: createHash("sha256").update("hello world").digest("hex"),
			});
			const deep = await childNamed(nested?.id ?? "", "deep");
			expect(deep?.type).toBe("folder");
			const dataJson = await childNamed(deep?.id ?? "", "data.json");
			expect(dataJson).toMatchObject({
				type: "file",
				mimeType: "application/json",
				extension: "json",
			});
			const dataPlacement = (await activePlacementsOf(dataJson?.id ?? ""))[0];
			expect(dataPlacement?.checksum).toBe(
				createHash("sha256").update('{"ok":true}').digest("hex"),
			);
			expect(
				storage
					.readObject(defaultConnection.id, dataPlacement?.objectKey ?? "")
					?.toString("utf8"),
			).toBe('{"ok":true}');

			const emptyDir = await childNamed(rootFolder?.id ?? "", "emptydir");
			expect(emptyDir?.type).toBe("folder");
			expect(await childrenOf(rootFolder?.id ?? "")).toHaveLength(3);
			expect(await resultNodeNamed("bundle")).not.toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行解压归档：zip-slip 条目跳过，合法条目仍解压并反斜杠归一化", async () => {
			const zip = buildRawZip([
				{ name: "../escape.txt", content: "escape" },
				{ name: "dir/../../escape2.txt", content: "escape2" },
				{ name: "/absolute.txt", content: "absolute" },
				{ name: "bad:name.txt", content: "colon" },
				{ name: "nul\u0000name.txt", content: "nul" },
				{ name: "win\\path.txt", content: "backslash" },
				{ name: "good/ok.txt", content: "ok" },
			]);
			const source = await createStoredZip("slip.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "slip",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			const rootFolder = await childNamed(rootId, "slip");
			expect(rootFolder?.id).toBe(result?.resultNodeId);
			expect((await childrenOf(rootId)).map((row) => row.name).sort()).toEqual([
				"slip",
				"slip.zip",
			]);
			expect(
				(await childrenOf(rootFolder?.id ?? "")).map((row) => row.name).sort(),
			).toEqual(["good", "win"]);
			const good = await childNamed(rootFolder?.id ?? "", "good");
			const ok = await childNamed(good?.id ?? "", "ok.txt");
			const okPlacement = (await activePlacementsOf(ok?.id ?? ""))[0];
			expect(
				storage
					.readObject(defaultConnection.id, okPlacement?.objectKey ?? "")
					?.toString("utf8"),
			).toBe("ok");
			const win = await childNamed(rootFolder?.id ?? "", "win");
			const pathFile = await childNamed(win?.id ?? "", "path.txt");
			const pathPlacement = (await activePlacementsOf(pathFile?.id ?? ""))[0];
			expect(
				storage
					.readObject(defaultConnection.id, pathPlacement?.objectKey ?? "")
					?.toString("utf8"),
			).toBe("backslash");
			expect(await childNamed(rootFolder?.id ?? "", "escape.txt")).toBeNull();
			expect(await childNamed(rootId, "escape.txt")).toBeNull();
			expect(await childNamed(rootId, "escape2.txt")).toBeNull();
			expect(await childNamed(rootId, "absolute.txt")).toBeNull();
			expect(await childNamed(rootFolder?.id ?? "", "bad:name.txt")).toBeNull();
			expect(await resultNodeNamed("bad:name.txt")).toBeNull();
		});

		it("执行解压归档：SymbolicLink 条目跳过，不创建链接内容文件", async () => {
			const source = await createStoredFile("fake.zip", "not-a-real-zip");
			const task = await insertArchiveTask({
				type: "extract",
				name: "fake",
				sourceNodeId: source.id,
			});
			// unzipper 0.12.5 的 Parse(forceStream) 不产出 SymbolicLink 类型；
			// 这里用解析流桩注入 SymbolicLink 条目，覆盖模块对该类型的防御性跳过。
			const originalParse = unzipper.Parse;
			const fakeParse = (() =>
				createFakeParseStream([
					makeFakeEntry({ path: "link", type: "SymbolicLink" }),
					makeFakeEntry({ path: "ok.txt", type: "File", content: "ok" }),
				])) as unknown as typeof unzipper.Parse;
			(unzipper as unknown as { Parse: typeof unzipper.Parse }).Parse =
				fakeParse;
			try {
				const result = await module.execute(task.id);

				expect(result).toMatchObject({
					status: "completed",
					progress: 100,
					error: null,
				});
				const rootFolder = await childNamed(rootId, "fake");
				expect(rootFolder?.id).toBe(result?.resultNodeId);
				expect(
					(await childrenOf(rootFolder?.id ?? "")).map((row) => row.name),
				).toEqual(["ok.txt"]);
				const ok = await childNamed(rootFolder?.id ?? "", "ok.txt");
				const placement = (await activePlacementsOf(ok?.id ?? ""))[0];
				expect(
					storage
						.readObject(defaultConnection.id, placement?.objectKey ?? "")
						?.toString("utf8"),
				).toBe("ok");
			} finally {
				(unzipper as unknown as { Parse: typeof unzipper.Parse }).Parse =
					originalParse;
			}
		});

		it("执行解压归档：压缩比超过上限拒绝解压并记为 failed", async () => {
			// 用本地头写明真实大小 + raw deflate 构造高压缩比条目（archiver 走 data descriptor，本地头大小为 0）。
			const zip = buildRawZip([
				{ name: "bomb.txt", content: Buffer.alloc(200_000, 0x61), method: 8 },
			]);
			const source = await createStoredZip("ratio.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "ratio",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "failed",
				resultNodeId: null,
			});
			expect(result?.error).toBe("ZIP 压缩比异常，已拒绝解压");
			expect(result?.progress).toBeLessThan(100);
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			const rootFolder = await childNamed(rootId, "ratio");
			expect(rootFolder?.type).toBe("folder");
			expect(await childrenOf(rootFolder?.id ?? "")).toEqual([]);
			const row = await taskRow(task.id);
			expect(row.status).toBe("failed");
			expect(row.error).toBe("ZIP 压缩比异常，已拒绝解压");
		});

		it("执行解压归档：条目数超过上限记为 failed 并停止解析", async () => {
			const entries = Array.from({ length: 10_001 }, (_, index) => ({
				name: `../skip-${index}.txt`,
				content: "",
			}));
			const zip = buildRawZip(entries);
			const source = await createStoredZip("toomany.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "toomany",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "failed",
				resultNodeId: null,
			});
			expect(result?.error).toBe("ZIP 条目数超过限制");
			expect(result?.progress).toBeLessThan(100);
			const rootFolder = await childNamed(rootId, "toomany");
			expect(rootFolder?.type).toBe("folder");
			expect(await childrenOf(rootFolder?.id ?? "")).toEqual([]);
			const row = await taskRow(task.id);
			expect(row.status).toBe("failed");
			expect(row.error).toBe("ZIP 条目数超过限制");
		});

		it("执行解压归档：解压总量超过上限记为 failed 并拒绝解压", async () => {
			const zip = buildRawZip([
				{
					name: "huge.bin",
					content: Buffer.from("x"),
					zip64UncompressedSize: 50 * 1024 * 1024 * 1024 + 1,
				},
			]);
			const source = await createStoredZip("toobig.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "toobig",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "failed",
				resultNodeId: null,
			});
			expect(result?.error).toBe("ZIP 解压总量超过限制");
			expect(result?.progress).toBeLessThan(100);
			const rootFolder = await childNamed(rootId, "toobig");
			expect(rootFolder?.type).toBe("folder");
			expect(await childrenOf(rootFolder?.id ?? "")).toEqual([]);
			const row = await taskRow(task.id);
			expect(row.status).toBe("failed");
			expect(row.error).toBe("ZIP 解压总量超过限制");
		});

		it("执行解压归档：空 ZIP 仍创建根文件夹并完成", async () => {
			const zip = await buildZip([]);
			const source = await createStoredZip("empty.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "empty",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			const rootFolder = await childNamed(rootId, "empty");
			expect(rootFolder).toMatchObject({
				type: "folder",
				id: result?.resultNodeId,
			});
			expect(await childrenOf(rootFolder?.id ?? "")).toEqual([]);
			expect(await resultNodeNamed("empty")).not.toBeNull();
		});

		it("执行解压归档：根目录同名追加唯一后缀并去掉任务名残留的 .zip", async () => {
			const existing = await insertNode({ name: "docs", type: "folder" });
			const zip = await buildZip([{ name: "inside.txt", content: "inside" }]);
			const source = await createStoredZip("docs.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "docs.zip",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			const folder = await childNamed(rootId, "docs (1)");
			expect(folder).toMatchObject({
				type: "folder",
				id: result?.resultNodeId,
			});
			expect(await childNamed(folder?.id ?? "", "inside.txt")).not.toBeNull();
			const original = await childNamed(rootId, "docs");
			expect(original?.id).toBe(existing.id);
			expect(await childrenOf(existing.id)).toEqual([]);
		});

		it("执行解压归档：同名文件 keepBoth 保留两份内容与校验和", async () => {
			const zip = buildRawZip([
				{ name: "dup.txt", content: "first" },
				{ name: "dup.txt", content: "second" },
			]);
			const source = await createStoredZip("dup.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "dup",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			const rootFolder = await childNamed(rootId, "dup");
			expect(rootFolder?.id).toBe(result?.resultNodeId);
			const children = await childrenOf(rootFolder?.id ?? "");
			expect(children.map((row) => row.name).sort()).toEqual([
				"dup (1).txt",
				"dup.txt",
			]);
			const first = children.find((row) => row.name === "dup.txt");
			const second = children.find((row) => row.name === "dup (1).txt");
			expect(first?.checksum).toBe(
				createHash("sha256").update("first").digest("hex"),
			);
			expect(second?.checksum).toBe(
				createHash("sha256").update("second").digest("hex"),
			);
			const firstPlacement = (await activePlacementsOf(first?.id ?? ""))[0];
			const secondPlacement = (await activePlacementsOf(second?.id ?? ""))[0];
			expect(
				storage
					.readObject(defaultConnection.id, firstPlacement?.objectKey ?? "")
					?.toString("utf8"),
			).toBe("first");
			expect(
				storage
					.readObject(defaultConnection.id, secondPlacement?.objectKey ?? "")
					?.toString("utf8"),
			).toBe("second");
		});

		it("执行解压归档：running 视为队列重试继续执行并完成", async () => {
			const zip = await buildZip([{ name: "retry.txt", content: "retry" }]);
			const source = await createStoredZip("retry.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				status: "running",
				progress: 30,
				name: "retry",
				sourceNodeId: source.id,
			});

			const result = await module.execute(task.id);

			expect(result).toMatchObject({
				status: "completed",
				progress: 100,
				error: null,
			});
			const rootFolder = await childNamed(rootId, "retry");
			expect(rootFolder?.id).toBe(result?.resultNodeId);
			expect(
				await childNamed(rootFolder?.id ?? "", "retry.txt"),
			).not.toBeNull();
		});

		it("执行解压归档：源节点/放置缺失与对象读取失败均记为 failed 且不抛错", async () => {
			const noPlacement = await insertNode({
				name: "noplace.zip",
				type: "file",
				mimeType: "application/zip",
				size: 10,
			});
			const t1 = await insertArchiveTask({
				type: "extract",
				name: "noplace",
				sourceNodeId: noPlacement.id,
			});
			const r1 = await module.execute(t1.id);
			expect(r1).toMatchObject({
				id: t1.id,
				status: "failed",
				resultNodeId: null,
			});
			expect(r1?.error).toBe("ZIP 文件内容不存在");
			expect(r1?.progress).toBeLessThan(100);
			expect(r1?.finishedAt?.toISOString()).toBe(clock.now().toISOString());

			const t2 = await insertArchiveTask({
				type: "extract",
				name: "missing",
				sourceNodeId: `node_missing_${randomUUID()}`,
			});
			const r2 = await module.execute(t2.id);
			expect(r2).toMatchObject({ status: "failed", resultNodeId: null });
			expect(r2?.error).toContain("文件或文件夹不存在");
			expect(r2?.progress).toBeLessThan(100);

			const t3 = await insertArchiveTask({
				type: "extract",
				name: "nosource",
				sourceNodeId: null,
			});
			const r3 = await module.execute(t3.id);
			expect(r3).toMatchObject({ status: "failed", resultNodeId: null });
			expect(r3?.error).toBe("ZIP 文件内容不存在");

			const dangling = await insertNode({
				name: "dangling.zip",
				type: "file",
				mimeType: "application/zip",
				size: 10,
			});
			const now = clock.now();
			await db.insert(objectPlacements).values({
				id: `plc_arc_${randomUUID().replace(/-/g, "")}`,
				nodeId: dangling.id,
				connectionId: defaultConnection.id,
				objectKey: `missing_${randomUUID().replace(/-/g, "")}`,
				size: 10,
				checksum: null,
				status: "active",
				createdAt: now,
				updatedAt: now,
			});
			const t4 = await insertArchiveTask({
				type: "extract",
				name: "dangling",
				sourceNodeId: dangling.id,
			});
			const r4 = await module.execute(t4.id);
			expect(r4).toMatchObject({ status: "failed", resultNodeId: null });
			expect(r4?.error).toContain("对象读取失败");
			expect(r4?.progress).toBeLessThan(100);
			expect(r4?.finishedAt?.toISOString()).toBe(clock.now().toISOString());

			expect(await resultNodeNamed("noplace")).toBeNull();
			expect(await resultNodeNamed("missing")).toBeNull();
			expect(await resultNodeNamed("nosource")).toBeNull();
			expect(await resultNodeNamed("dangling")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行解压归档：默认连接缺失属业务失败，记为 failed 且不抛错", async () => {
			const zip = await buildZip([{ name: "a.txt", content: "alpha" }]);
			const source = await createStoredZip("nodefault.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "nodefault",
				sourceNodeId: source.id,
			});
			await db
				.update(storageConnections)
				.set({ isDefault: false })
				.where(eq(storageConnections.isDefault, true));
			try {
				const result = await module.execute(task.id);
				expect(result).toMatchObject({
					status: "failed",
					error: "尚未配置默认存储连接",
					resultNodeId: null,
				});
				expect(result?.progress).toBeLessThan(100);
				expect(await resultNodeNamed("nodefault")).toBeNull();
				const row = await taskRow(task.id);
				expect(row.status).toBe("failed");
				expect(row.error).toBe("尚未配置默认存储连接");
			} finally {
				await db
					.update(storageConnections)
					.set({ isDefault: true })
					.where(eq(storageConnections.id, defaultConnection.id));
			}
		});

		it("执行解压归档：条目边界取消保持 cancelled，后续条目不提交且不写 failed", async () => {
			const zip = await buildZip([
				{ name: "first.txt", content: "first" },
				{ name: "second.txt", content: "second" },
				{ name: "third.txt", content: "third" },
			]);
			const source = await createStoredZip("cancel.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "cancel",
				sourceNodeId: source.id,
			});
			let putCalls = 0;
			const wrapped = wrapStorage(storage, {
				putObject: async (key, body, options, inner) => {
					putCalls += 1;
					if (putCalls === 1) {
						await module.cancel({ taskId: task.id, userId: testUserId });
					}
					return inner.putObject(key, body, options);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(row.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			expect(row.progress).toBeLessThan(100);
			// 取消前已创建的根目录与已提交的首个文件保留；后续条目不再处理。
			const rootFolder = await childNamed(rootId, "cancel");
			expect(rootFolder?.type).toBe("folder");
			expect(
				(await childrenOf(rootFolder?.id ?? "")).map((row) => row.name),
			).toEqual(["first.txt"]);
			expect(await childNamed(rootFolder?.id ?? "", "second.txt")).toBeNull();
			expect(await childNamed(rootFolder?.id ?? "", "third.txt")).toBeNull();
			expect(await resultNodeNamed("cancel")).not.toBeNull();
			expect(await resultNodeNamed("second.txt")).toBeNull();
			expect(await resultNodeNamed("third.txt")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("解压归档已完成时不能取消或重试，执行入口原样返回终态", async () => {
			const PAST = new Date("2026-01-01T00:00:00.000Z");
			const task = await insertArchiveTask({
				type: "extract",
				status: "completed",
				progress: 100,
				name: "done",
				sourceNodeId: null,
				error: null,
				finishedAt: PAST,
				createdAt: PAST,
				updatedAt: PAST,
			});

			await expect(
				module.cancel({ taskId: task.id, userId: testUserId }),
			).rejects.toMatchObject({
				code: "status_not_allowed",
				message: "任务已结束，不能取消",
			});
			await expect(
				module.retry({ taskId: task.id, userId: testUserId }),
			).rejects.toMatchObject({
				code: "status_not_allowed",
				message: "只有失败或已取消的任务可以重试",
			});

			const row = await taskRow(task.id);
			expect(row.status).toBe("completed");
			expect(row.progress).toBe(100);
			expect(row.error).toBeNull();
			expect(row.finishedAt?.toISOString()).toBe(PAST.toISOString());
			expect(row.updatedAt.toISOString()).toBe(PAST.toISOString());
			expect(await resultNodeNamed("done")).toBeNull();

			const executed = await module.execute(task.id);
			expect(executed).toMatchObject({
				id: task.id,
				status: "completed",
				progress: 100,
				resultNodeId: null,
			});
			expect(executed?.updatedAt.toISOString()).toBe(PAST.toISOString());
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行解压归档：failed/cancelled 终态原样返回，不执行也不覆盖", async () => {
			const PAST = new Date("2026-01-01T00:00:00.000Z");
			const cases = [
				{ status: "failed", error: "旧失败原因", progress: 42 },
				{ status: "cancelled", error: "用户已取消", progress: 17 },
			];
			for (const item of cases) {
				const task = await insertArchiveTask({
					type: "extract",
					status: item.status,
					error: item.error,
					progress: item.progress,
					name: `terminal-${item.status}`,
					sourceNodeId: null,
					finishedAt: PAST,
					createdAt: PAST,
					updatedAt: PAST,
				});

				const result = await module.execute(task.id);

				expect(result).toMatchObject({
					id: task.id,
					status: item.status,
					error: item.error,
					progress: item.progress,
					resultNodeId: null,
				});
				expect(result?.updatedAt.toISOString()).toBe(PAST.toISOString());
				expect(result?.finishedAt?.toISOString()).toBe(PAST.toISOString());
				expect(await resultNodeNamed(task.name)).toBeNull();
			}
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行解压归档：业务失败收尾遇到并发取消时条件更新不覆盖 cancelled", async () => {
			const dangling = await insertNode({
				name: "cancel-fail.zip",
				type: "file",
				mimeType: "application/zip",
				size: 10,
			});
			const now = clock.now();
			await db.insert(objectPlacements).values({
				id: `plc_arc_${randomUUID().replace(/-/g, "")}`,
				nodeId: dangling.id,
				connectionId: defaultConnection.id,
				objectKey: `missing_${randomUUID().replace(/-/g, "")}`,
				size: 10,
				checksum: null,
				status: "active",
				createdAt: now,
				updatedAt: now,
			});
			const task = await insertArchiveTask({
				type: "extract",
				name: "cancel-fail",
				sourceNodeId: dangling.id,
			});
			const wrapped = wrapStorage(storage, {
				getObject: async (key, range, inner) => {
					await module.cancel({ taskId: task.id, userId: testUserId });
					return inner.getObject(key, range);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			const row = await taskRow(task.id);
			expect(row.status).toBe("cancelled");
			expect(row.error).toBe("用户已取消");
			expect(row.resultNodeId).toBeNull();
			expect(row.progress).toBeLessThan(100);
			expect(await resultNodeNamed("cancel-fail")).toBeNull();
			expect(queue.jobs).toHaveLength(0);
		});

		it("执行解压归档：取消发生在最后一个条目期间时收尾不覆盖 cancelled 且不写 resultNodeId", async () => {
			const zip = await buildZip([{ name: "only.txt", content: "only" }]);
			const source = await createStoredZip("last-cancel.zip", zip);
			const task = await insertArchiveTask({
				type: "extract",
				name: "last-cancel",
				sourceNodeId: source.id,
			});
			const wrapped = wrapStorage(storage, {
				putObject: async (key, body, options, inner) => {
					await module.cancel({ taskId: task.id, userId: testUserId });
					return inner.putObject(key, body, options);
				},
			});
			const exec = createArchiveTaskModule({
				db,
				storage: wrapped,
				queue,
				now: clock.now,
			});

			const result = await exec.execute(task.id);

			expect(result).toMatchObject({
				id: task.id,
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(result?.finishedAt?.toISOString()).toBe(clock.now().toISOString());
			const row = await taskRow(task.id);
			expect(row).toMatchObject({
				status: "cancelled",
				error: "用户已取消",
				resultNodeId: null,
			});
			expect(row.progress).toBeLessThan(100);
			// 已提交的根目录与文件保留，但收尾不写 resultNodeId、不写 failed。
			const rootFolder = await childNamed(rootId, "last-cancel");
			expect(rootFolder?.type).toBe("folder");
			expect(
				(await childrenOf(rootFolder?.id ?? "")).map((row) => row.name),
			).toEqual(["only.txt"]);
			expect(queue.jobs).toHaveLength(0);
		});
	});
});
