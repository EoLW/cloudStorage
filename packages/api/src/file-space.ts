import type { Readable } from "node:stream";

import {
	adminFavorites,
	adminRecentItems,
	and,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	inArray,
	isNotNull,
	isNull,
	objectPlacements,
	type StorageConnectionRow,
	shareLinks,
	sql,
	storageConnections,
	syncTasks,
} from "@cloudstorage/db";
import { generateObjectKey, sha256Hex } from "@cloudstorage/storage";

import type { QueuePort, StorageService } from "./context";
import { badRequest, conflict, forbidden, notFound } from "./lib/errors";
import {
	appendUniqueSuffix,
	extensionOf,
	guessMimeType,
	normalizeNameKey,
	validateNodeName,
} from "./lib/names";

export type FileSpaceDeps = {
	db: Database;
	storage: Pick<StorageService, "adapterFor" | "removeThumbnail">;
	queue: Pick<QueuePort, "enqueue">;
	now?: () => Date;
};

export type ActorInfo = {
	actorId?: string | null;
	actorName?: string | null;
};

export type CreateFolderInput = {
	parentId?: string | null;
	name: string;
} & ActorInfo;

export type EnsureFolderPathInput = {
	parentId?: string | null;
	segments: string[];
} & ActorInfo;

export type EnsureFolderPathResult = {
	folderId: string | null;
	created: DriveNodeRow[];
};

export type CommitConflictPolicy = "overwrite" | "keepBoth" | "skip" | "fail";

export type CommitFileSource =
	| {
			kind: "bytes";
			content: Buffer | Uint8Array | Readable;
			size?: number;
			checksum?: string | null;
			connectionId?: string;
	  }
	| {
			kind: "object";
			connectionId: string;
			objectKey: string;
			size: number;
			checksum?: string | null;
	  };

export type CommitFileInput = {
	parentId?: string | null;
	name: string;
	mimeType?: string | null;
	conflict?: CommitConflictPolicy;
	source: CommitFileSource;
} & ActorInfo;

export type CommitFileResult =
	| {
			skipped: true;
			node: null;
			existing: DriveNodeRow;
			overwrittenNodeIds: string[];
	  }
	| {
			skipped: false;
			node: DriveNodeRow;
			existing: DriveNodeRow | null;
			overwrittenNodeIds: string[];
	  };

export type RenameInput = {
	nodeId: string;
	name: string;
} & ActorInfo;

export type RenameResult = {
	node: DriveNodeRow;
	previousName: string;
};

export type MoveInput = {
	nodeIds: string[];
	targetParentId?: string | null;
	newName?: string;
	overwrite?: boolean;
} & ActorInfo;

export type MoveResult = {
	moved: DriveNodeRow[];
	overwrittenNodeIds: string[];
};

export type CopyConflictPolicy = "suffix" | "overwrite" | "fail";

export type CopyInput = {
	nodeIds: string[];
	targetParentId?: string | null;
	newName?: string;
	conflict?: CopyConflictPolicy;
} & ActorInfo;

export type CopyResult = {
	copied: DriveNodeRow[];
	overwrittenNodeIds: string[];
};

export type MoveToTrashInput = {
	nodeIds: string[];
} & ActorInfo;

export type MoveToTrashResult = {
	trashed: Array<{ node: DriveNodeRow; subtreeSize: number }>;
	trashBatchId: string;
};

export type RestoreFromTrashInput = {
	nodeIds: string[];
	conflict?: "cancel" | "suffix";
} & ActorInfo;

export type RestoreFromTrashResult = {
	restored: Array<{ id: string; name: string; parentId: string | null }>;
	failed: Array<{ id: string; reason: string }>;
};

export type PurgeInput = {
	nodeIds: string[];
};

export type PurgeResult = {
	purgedCount: number;
	purgedNodeIds: string[];
	deletedObjects: Array<{ connectionId: string; objectKey: string }>;
};

type DbExecutor = Pick<Database, "select" | "insert" | "update" | "delete">;

function actorPatch(actor?: ActorInfo) {
	return {
		...(actor?.actorId !== undefined ? { updatedById: actor.actorId } : {}),
		...(actor?.actorName !== undefined
			? { updatedByName: actor.actorName }
			: {}),
	};
}

function createdActorFields(actor?: ActorInfo) {
	return {
		createdById: actor?.actorId ?? null,
		createdByName: actor?.actorName ?? null,
		updatedById: actor?.actorId ?? null,
		updatedByName: actor?.actorName ?? null,
	};
}

function newId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;
}

function isThumbnailEligible(mimeType: string | null | undefined): boolean {
	return Boolean(
		mimeType?.startsWith("image/") && mimeType !== "image/svg+xml",
	);
}

async function collectBytes(
	body: Buffer | Uint8Array | Readable,
): Promise<Buffer> {
	if (Buffer.isBuffer(body)) return body;
	if (body instanceof Uint8Array) return Buffer.from(body);
	const chunks: Buffer[] = [];
	for await (const chunk of body) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

async function getNodeById(
	executor: DbExecutor,
	id: string,
): Promise<DriveNodeRow | null> {
	const rows = await executor
		.select()
		.from(driveNodes)
		.where(eq(driveNodes.id, id))
		.limit(1);
	return rows[0] ?? null;
}

async function getActiveNode(
	executor: DbExecutor,
	id: string,
): Promise<DriveNodeRow> {
	const node = await getNodeById(executor, id);
	if (!node || node.deletedAt) throw notFound("文件或文件夹不存在");
	return node;
}

async function getActiveFolder(
	executor: DbExecutor,
	parentId: string | null | undefined,
): Promise<DriveNodeRow | null> {
	if (!parentId) return null;
	const node = await getActiveNode(executor, parentId);
	if (node.type !== "folder") throw badRequest("目标不是文件夹");
	return node;
}

async function getActiveChildren(
	executor: DbExecutor,
	parentId: string | null,
): Promise<DriveNodeRow[]> {
	const parentCondition = parentId
		? eq(driveNodes.parentId, parentId)
		: isNull(driveNodes.parentId);
	return executor
		.select()
		.from(driveNodes)
		.where(and(parentCondition, isNull(driveNodes.deletedAt)));
}

async function findActiveSibling(
	executor: DbExecutor,
	parentId: string | null,
	nameNormalized: string,
): Promise<DriveNodeRow | null> {
	const parentCondition = parentId
		? eq(driveNodes.parentId, parentId)
		: isNull(driveNodes.parentId);
	const rows = await executor
		.select()
		.from(driveNodes)
		.where(
			and(
				parentCondition,
				eq(driveNodes.nameNormalized, nameNormalized),
				isNull(driveNodes.deletedAt),
			),
		)
		.limit(1);
	return rows[0] ?? null;
}

async function collectSubtreeIds(
	executor: DbExecutor,
	rootIds: string[],
	options?: { activeOnly?: boolean },
): Promise<string[]> {
	const result = new Set<string>(rootIds);
	let frontier = [...rootIds];
	let guard = 0;
	while (frontier.length && guard < 1000) {
		const condition = options?.activeOnly
			? and(
					inArray(driveNodes.parentId, frontier),
					isNull(driveNodes.deletedAt),
				)
			: inArray(driveNodes.parentId, frontier);
		const rows = await executor
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(condition);
		const next: string[] = [];
		for (const row of rows) {
			if (result.has(row.id)) continue;
			result.add(row.id);
			next.push(row.id);
		}
		frontier = next;
		guard += 1;
	}
	return [...result];
}

async function softDeleteSubtree(
	executor: DbExecutor,
	rootIds: string[],
	timestamp: Date,
	batchId: string,
	actor?: ActorInfo,
): Promise<string[]> {
	const subtreeIds = await collectSubtreeIds(executor, rootIds, {
		activeOnly: true,
	});
	if (!subtreeIds.length) return [];
	await executor
		.update(driveNodes)
		.set({
			deletedAt: timestamp,
			trashBatchId: batchId,
			originalParentId: sql`${driveNodes.parentId}`,
			...actorPatch(actor),
			updatedAt: timestamp,
		})
		.where(
			and(inArray(driveNodes.id, subtreeIds), isNull(driveNodes.deletedAt)),
		);
	await executor
		.update(shareLinks)
		.set({ revokedAt: timestamp })
		.where(
			and(inArray(shareLinks.nodeId, subtreeIds), isNull(shareLinks.revokedAt)),
		);
	return subtreeIds;
}

async function getConnectionById(
	executor: DbExecutor,
	id: string,
): Promise<StorageConnectionRow | null> {
	const rows = await executor
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.id, id))
		.limit(1);
	return rows[0] ?? null;
}

async function getDefaultConnectionOrThrow(
	executor: DbExecutor,
): Promise<StorageConnectionRow> {
	const rows = await executor
		.select()
		.from(storageConnections)
		.where(eq(storageConnections.isDefault, true))
		.limit(1);
	const connection = rows[0];
	if (!connection) throw notFound("尚未配置默认存储连接");
	return connection;
}

async function assertNotDescendant(
	executor: DbExecutor,
	nodeId: string,
	targetParentId: string | null,
): Promise<void> {
	if (!targetParentId) return;
	let cursor: string | null = targetParentId;
	let guard = 0;
	while (cursor && guard < 500) {
		if (cursor === nodeId) {
			throw badRequest("不能把文件夹移动或复制到自身及其子目录中");
		}
		const node = await getNodeById(executor, cursor);
		cursor = node?.parentId ?? null;
		guard += 1;
	}
}

type CopyPlanNode = {
	newId: string;
	source: DriveNodeRow;
	parentNewId: string | null;
	objectCopy?: {
		sourceConnectionId: string;
		sourceObjectKey: string;
		newObjectKey: string;
		size: number;
		checksum: string | null;
	};
	children: CopyPlanNode[];
};

async function buildCopyPlan(
	executor: DbExecutor,
	source: DriveNodeRow,
	parentNewId: string | null,
): Promise<CopyPlanNode> {
	const copiedId = newId("node");
	if (source.type === "file") {
		const placements = await executor
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, source.id),
					eq(objectPlacements.status, "active"),
				),
			)
			.limit(1);
		const active = placements[0];
		return {
			newId: copiedId,
			source,
			parentNewId,
			objectCopy: active
				? {
						sourceConnectionId: active.connectionId,
						sourceObjectKey: active.objectKey,
						newObjectKey: generateObjectKey(source.extension),
						size: Number(active.size),
						checksum: active.checksum,
					}
				: undefined,
			children: [],
		};
	}

	const children = await getActiveChildren(executor, source.id);
	const childPlans: CopyPlanNode[] = [];
	for (const child of children) {
		childPlans.push(await buildCopyPlan(executor, child, copiedId));
	}
	return {
		newId: copiedId,
		source,
		parentNewId,
		children: childPlans,
	};
}

function flattenCopyPlan(plan: CopyPlanNode): CopyPlanNode[] {
	const result: CopyPlanNode[] = [plan];
	for (const child of plan.children) {
		result.push(...flattenCopyPlan(child));
	}
	return result;
}

export function createFileSpace(deps: FileSpaceDeps) {
	const { db, storage, queue } = deps;
	const now = deps.now ?? (() => new Date());

	async function enqueueThumbnailIfEligible(
		nodeId: string,
		mimeType: string | null | undefined,
	): Promise<void> {
		if (!isThumbnailEligible(mimeType)) return;
		await queue
			.enqueue("thumbnail.generate", { nodeId })
			.catch((error: unknown) => {
				console.error(
					"[file-space] 缩略图任务入队失败",
					error instanceof Error ? error.message : String(error),
				);
			});
	}

	async function isWritable(): Promise<boolean> {
		const rows = await db
			.select({ id: syncTasks.id })
			.from(syncTasks)
			.where(inArray(syncTasks.status, ["queued", "running", "paused"]))
			.limit(1);
		return rows.length === 0;
	}

	async function assertWritable(): Promise<void> {
		if (!(await isWritable())) {
			throw forbidden("文件空间正在同步，暂时处于只读状态");
		}
	}

	async function createFolder(input: CreateFolderInput): Promise<DriveNodeRow> {
		await assertWritable();
		const { name, normalized } = validateNodeName(input.name);
		const parentId = input.parentId ?? null;
		if (parentId) await getActiveFolder(db, parentId);
		const existing = await findActiveSibling(db, parentId, normalized);
		if (existing) {
			throw conflict("同一文件夹内已存在同名文件或文件夹");
		}
		const timestamp = now();
		const inserted = await db
			.insert(driveNodes)
			.values({
				id: newId("node"),
				parentId,
				parentKey: parentId ?? "root",
				name,
				nameNormalized: normalized,
				type: "folder",
				size: 0,
				...createdActorFields(input),
				createdAt: timestamp,
				updatedAt: timestamp,
			})
			.returning();
		const created = inserted[0];
		if (!created) throw notFound("文件夹创建失败");
		return created;
	}

	async function ensureFolderPath(
		input: EnsureFolderPathInput,
	): Promise<EnsureFolderPathResult> {
		await assertWritable();
		let currentParentId = input.parentId ?? null;
		if (currentParentId) {
			await getActiveFolder(db, currentParentId);
		}
		const created: DriveNodeRow[] = [];
		for (const rawSegment of input.segments) {
			const { name, normalized } = validateNodeName(rawSegment);
			const existing = await findActiveSibling(db, currentParentId, normalized);
			if (existing) {
				if (existing.type !== "folder") {
					throw conflict(`路径冲突：${existing.name} 是文件而非文件夹`);
				}
				currentParentId = existing.id;
				continue;
			}
			const timestamp = now();
			const inserted = await db
				.insert(driveNodes)
				.values({
					id: newId("node"),
					parentId: currentParentId,
					parentKey: currentParentId ?? "root",
					name,
					nameNormalized: normalized,
					type: "folder",
					size: 0,
					...createdActorFields(input),
					createdAt: timestamp,
					updatedAt: timestamp,
				})
				.returning();
			const folder = inserted[0];
			if (!folder) throw notFound("文件夹创建失败");
			created.push(folder);
			currentParentId = folder.id;
		}
		return { folderId: currentParentId, created };
	}

	async function commitFile(input: CommitFileInput): Promise<CommitFileResult> {
		let pendingCleanup: {
			connection: StorageConnectionRow | null;
			connectionId: string;
			objectKey: string;
		} | null =
			input.source.kind === "object"
				? {
						connection: null,
						connectionId: input.source.connectionId,
						objectKey: input.source.objectKey,
					}
				: null;
		let compensated = false;

		const compensateObject = async () => {
			if (compensated || !pendingCleanup) return;
			compensated = true;
			try {
				const conn =
					pendingCleanup.connection ??
					(await getConnectionById(db, pendingCleanup.connectionId));
				if (!conn) return;
				await storage
					.adapterFor(conn)
					.deleteObject(pendingCleanup.objectKey)
					.catch(() => undefined);
			} catch {
				// 补偿清理失败不覆盖原始业务错误
			}
		};

		let result: CommitFileResult;
		try {
			await assertWritable();
			const { name: validName, normalized: initialNormalized } =
				validateNodeName(input.name);
			const parentId = input.parentId ?? null;
			if (parentId) await getActiveFolder(db, parentId);
			const conflictPolicy: CommitConflictPolicy = input.conflict ?? "fail";

			// 对于 skip / fail，先做一次前置检查避免无谓写入物理对象
			if (conflictPolicy === "skip" || conflictPolicy === "fail") {
				const existing = await findActiveSibling(
					db,
					parentId,
					initialNormalized,
				);
				if (existing) {
					if (conflictPolicy === "skip") {
						if (input.source.kind === "object") {
							await compensateObject();
						}
						return {
							skipped: true,
							node: null,
							existing,
							overwrittenNodeIds: [],
						};
					}
					throw conflict("同一文件夹内已存在同名文件或文件夹");
				}
			}

			const resolvedMimeType = input.mimeType ?? guessMimeType(validName);
			const extension = extensionOf(validName);

			let connection: StorageConnectionRow;
			let objectKey: string;
			let size: number;
			let checksum: string | null;

			if (input.source.kind === "bytes") {
				connection = input.source.connectionId
					? ((await getConnectionById(db, input.source.connectionId)) ??
						(() => {
							throw notFound("存储连接不存在");
						})())
					: await getDefaultConnectionOrThrow(db);
				const buffer = await collectBytes(input.source.content);
				size = input.source.size ?? buffer.length;
				checksum = input.source.checksum ?? sha256Hex(buffer);
				objectKey = generateObjectKey(extension);
				const adapter = storage.adapterFor(connection);
				await adapter.putObject(objectKey, buffer, {
					contentType: resolvedMimeType,
					contentLength: size,
				});
				pendingCleanup = {
					connection,
					connectionId: connection.id,
					objectKey,
				};
			} else {
				const foundConnection = await getConnectionById(
					db,
					input.source.connectionId,
				);
				if (!foundConnection) throw notFound("存储连接不存在");
				connection = foundConnection;
				objectKey = input.source.objectKey;
				size = input.source.size;
				checksum = input.source.checksum ?? null;
				pendingCleanup = {
					connection,
					connectionId: connection.id,
					objectKey,
				};
			}

			result = await db.transaction(async (tx) => {
				const existing = await findActiveSibling(
					tx,
					parentId,
					initialNormalized,
				);
				let finalName = validName;
				let finalNormalized = initialNormalized;
				let overwrittenNodeIds: string[] = [];

				if (existing) {
					if (conflictPolicy === "skip") {
						return {
							skipped: true as const,
							node: null,
							existing,
							overwrittenNodeIds: [],
						};
					}
					if (conflictPolicy === "fail") {
						throw conflict("同一文件夹内已存在同名文件或文件夹");
					}
					if (conflictPolicy === "keepBoth") {
						const siblings = await getActiveChildren(tx, parentId);
						const existingSet = new Set(siblings.map((s) => s.nameNormalized));
						finalName = appendUniqueSuffix(validName, existingSet);
						finalNormalized = normalizeNameKey(finalName);
					} else if (conflictPolicy === "overwrite") {
						const timestamp = now();
						const batchId = newId("trash");
						overwrittenNodeIds = await softDeleteSubtree(
							tx,
							[existing.id],
							timestamp,
							batchId,
							input,
						);
					}
				}

				const timestamp = now();
				const nodeId = newId("node");
				const inserted = await tx
					.insert(driveNodes)
					.values({
						id: nodeId,
						parentId,
						parentKey: parentId ?? "root",
						name: finalName,
						nameNormalized: finalNormalized,
						type: "file",
						size,
						mimeType: resolvedMimeType,
						extension: extensionOf(finalName),
						checksum,
						...createdActorFields(input),
						createdAt: timestamp,
						updatedAt: timestamp,
					})
					.returning();
				const node = inserted[0];
				if (!node) throw notFound("文件创建失败");

				await tx.insert(objectPlacements).values({
					id: newId("plc"),
					nodeId,
					connectionId: connection.id,
					objectKey,
					size,
					checksum,
					status: "active",
					createdAt: timestamp,
					updatedAt: timestamp,
				});

				return {
					skipped: false as const,
					node,
					existing: existing ?? null,
					overwrittenNodeIds,
				};
			});
		} catch (error) {
			await compensateObject();
			throw error;
		}

		if (result.skipped) {
			await compensateObject();
			return result;
		}

		await enqueueThumbnailIfEligible(result.node.id, result.node.mimeType);
		return result;
	}

	async function rename(input: RenameInput): Promise<RenameResult> {
		await assertWritable();
		const node = await getActiveNode(db, input.nodeId);
		const { name, normalized } = validateNodeName(input.name);
		const clash = await findActiveSibling(db, node.parentId, normalized);
		if (clash && clash.id !== node.id) {
			throw conflict("同一文件夹内已存在同名文件或文件夹");
		}
		const timestamp = now();
		const updatedRows = await db
			.update(driveNodes)
			.set({
				name,
				nameNormalized: normalized,
				extension: node.type === "file" ? extensionOf(name) : null,
				...actorPatch(input),
				updatedAt: timestamp,
			})
			.where(eq(driveNodes.id, node.id))
			.returning();
		const updated = updatedRows[0];
		if (!updated) throw notFound("文件或文件夹不存在");
		return { node: updated, previousName: node.name };
	}

	async function move(input: MoveInput): Promise<MoveResult> {
		await assertWritable();
		if (input.newName !== undefined && input.nodeIds.length !== 1) {
			throw badRequest("批量移动不支持同时重命名");
		}
		const targetParentId = input.targetParentId ?? null;
		if (targetParentId) await getActiveFolder(db, targetParentId);

		return db.transaction(async (tx) => {
			const moved: DriveNodeRow[] = [];
			const overwrittenNodeIds: string[] = [];
			const timestamp = now();
			const batchId = newId("trash");

			for (const id of input.nodeIds) {
				const node = await getActiveNode(tx, id);
				if (node.id === targetParentId) {
					throw badRequest("不能把文件夹移动到自身");
				}
				await assertNotDescendant(tx, node.id, targetParentId);

				const targetNameInfo =
					input.newName !== undefined
						? validateNodeName(input.newName)
						: { name: node.name, normalized: node.nameNormalized };

				const clash = await findActiveSibling(
					tx,
					targetParentId,
					targetNameInfo.normalized,
				);
				if (clash && clash.id !== node.id) {
					if (!input.overwrite) {
						throw conflict(
							`目标文件夹中已存在同名项目：${targetNameInfo.name}`,
						);
					}
					const deletedIds = await softDeleteSubtree(
						tx,
						[clash.id],
						timestamp,
						batchId,
						input,
					);
					overwrittenNodeIds.push(...deletedIds);
				}

				const updatedRows = await tx
					.update(driveNodes)
					.set({
						parentId: targetParentId,
						parentKey: targetParentId ?? "root",
						name: targetNameInfo.name,
						nameNormalized: targetNameInfo.normalized,
						extension:
							node.type === "file"
								? extensionOf(targetNameInfo.name)
								: node.extension,
						...actorPatch(input),
						updatedAt: timestamp,
					})
					.where(eq(driveNodes.id, node.id))
					.returning();
				if (updatedRows[0]) moved.push(updatedRows[0]);
			}

			return { moved, overwrittenNodeIds };
		});
	}

	async function copy(input: CopyInput): Promise<CopyResult> {
		await assertWritable();
		if (input.newName !== undefined && input.nodeIds.length !== 1) {
			throw badRequest("批量复制不支持同时重命名");
		}
		const targetParentId = input.targetParentId ?? null;
		if (targetParentId) await getActiveFolder(db, targetParentId);
		const conflictPolicy: CopyConflictPolicy = input.conflict ?? "suffix";

		const defaultConnection = await getDefaultConnectionOrThrow(db);
		const defaultAdapter = storage.adapterFor(defaultConnection);

		const plans: CopyPlanNode[] = [];
		for (const id of input.nodeIds) {
			const source = await getActiveNode(db, id);
			await assertNotDescendant(db, source.id, targetParentId);
			plans.push(await buildCopyPlan(db, source, null));
		}

		const createdObjectKeys: string[] = [];
		const compensateObjects = async () => {
			for (const key of createdObjectKeys) {
				await defaultAdapter.deleteObject(key).catch(() => undefined);
			}
		};

		let result: {
			copied: DriveNodeRow[];
			overwrittenNodeIds: string[];
			thumbnailNodes: Array<{ id: string; mimeType: string | null }>;
		};

		try {
			// 先将所有文件物理对象复制到默认存储连接
			for (const rootPlan of plans) {
				for (const item of flattenCopyPlan(rootPlan)) {
					if (!item.objectCopy) continue;
					const { sourceConnectionId, sourceObjectKey, newObjectKey } =
						item.objectCopy;
					if (sourceConnectionId === defaultConnection.id) {
						await defaultAdapter.copyObject(sourceObjectKey, newObjectKey);
					} else {
						const srcConnection = await getConnectionById(
							db,
							sourceConnectionId,
						);
						if (!srcConnection) throw notFound("源存储连接不存在");
						const srcAdapter = storage.adapterFor(srcConnection);
						const fetched = await srcAdapter.getObject(sourceObjectKey);
						await defaultAdapter.putObject(newObjectKey, fetched.stream, {
							contentType: item.source.mimeType,
							contentLength: fetched.contentLength,
						});
					}
					createdObjectKeys.push(newObjectKey);
				}
			}

			// 再在单个数据库事务内原子落库整棵复制子树
			result = await db.transaction(async (tx) => {
				const timestamp = now();
				const batchId = newId("trash");
				const copied: DriveNodeRow[] = [];
				const overwrittenNodeIds: string[] = [];
				const thumbnailNodes: Array<{ id: string; mimeType: string | null }> =
					[];

				const existingSiblings = await getActiveChildren(tx, targetParentId);
				const siblingSet = new Set(
					existingSiblings.map((row) => row.nameNormalized),
				);

				for (const rootPlan of plans) {
					const rawBaseName =
						input.newName !== undefined
							? validateNodeName(input.newName).name
							: rootPlan.source.name;
					let rootFinalName = rawBaseName;
					let rootFinalNormalized = normalizeNameKey(rawBaseName);

					if (siblingSet.has(rootFinalNormalized)) {
						if (conflictPolicy === "suffix") {
							rootFinalName = appendUniqueSuffix(rawBaseName, siblingSet);
							rootFinalNormalized = normalizeNameKey(rootFinalName);
						} else if (conflictPolicy === "fail") {
							throw conflict(`目标文件夹中已存在同名项目：${rawBaseName}`);
						} else if (conflictPolicy === "overwrite") {
							const clash = await findActiveSibling(
								tx,
								targetParentId,
								rootFinalNormalized,
							);
							if (clash) {
								const deletedIds = await softDeleteSubtree(
									tx,
									[clash.id],
									timestamp,
									batchId,
									input,
								);
								overwrittenNodeIds.push(...deletedIds);
							}
						}
					}
					siblingSet.add(rootFinalNormalized);

					const flatNodes = flattenCopyPlan(rootPlan);
					for (const item of flatNodes) {
						const isRoot = item === rootPlan;
						const nodeParentId = isRoot ? targetParentId : item.parentNewId;
						const nodeName = isRoot ? rootFinalName : item.source.name;
						const nodeNormalized = isRoot
							? rootFinalNormalized
							: item.source.nameNormalized;

						const inserted = await tx
							.insert(driveNodes)
							.values({
								id: item.newId,
								parentId: nodeParentId,
								parentKey: nodeParentId ?? "root",
								name: nodeName,
								nameNormalized: nodeNormalized,
								type: item.source.type,
								size: Number(item.source.size),
								mimeType: item.source.mimeType,
								extension:
									item.source.type === "file"
										? extensionOf(nodeName)
										: item.source.extension,
								checksum: item.source.checksum,
								...createdActorFields(input),
								createdAt: timestamp,
								updatedAt: timestamp,
							})
							.returning();
						const row = inserted[0];
						if (!row) throw notFound("复制节点失败");
						if (isRoot) copied.push(row);

						if (item.objectCopy) {
							await tx.insert(objectPlacements).values({
								id: newId("plc"),
								nodeId: item.newId,
								connectionId: defaultConnection.id,
								objectKey: item.objectCopy.newObjectKey,
								size: item.objectCopy.size,
								checksum: item.objectCopy.checksum,
								status: "active",
								createdAt: timestamp,
								updatedAt: timestamp,
							});
						}

						if (item.source.type === "file") {
							thumbnailNodes.push({
								id: item.newId,
								mimeType: item.source.mimeType,
							});
						}
					}
				}

				return { copied, overwrittenNodeIds, thumbnailNodes };
			});
		} catch (error) {
			await compensateObjects();
			throw error;
		}

		for (const item of result.thumbnailNodes) {
			await enqueueThumbnailIfEligible(item.id, item.mimeType);
		}

		return {
			copied: result.copied,
			overwrittenNodeIds: result.overwrittenNodeIds,
		};
	}

	async function moveToTrash(
		input: MoveToTrashInput,
	): Promise<MoveToTrashResult> {
		await assertWritable();
		const batchId = newId("trash");
		const timestamp = now();

		const trashed = await db.transaction(async (tx) => {
			const items: Array<{ node: DriveNodeRow; subtreeSize: number }> = [];
			for (const id of input.nodeIds) {
				const node = await getNodeById(tx, id);
				if (!node || node.deletedAt) continue;
				const subtree = await softDeleteSubtree(
					tx,
					[node.id],
					timestamp,
					batchId,
					input,
				);
				items.push({ node, subtreeSize: subtree.length });
			}
			return items;
		});

		return { trashed, trashBatchId: batchId };
	}

	async function restoreFromTrash(
		input: RestoreFromTrashInput,
	): Promise<RestoreFromTrashResult> {
		await assertWritable();
		const conflictPolicy = input.conflict ?? "cancel";
		const restored: Array<{
			id: string;
			name: string;
			parentId: string | null;
		}> = [];
		const failed: Array<{ id: string; reason: string }> = [];

		for (const id of input.nodeIds) {
			const node = await getNodeById(db, id);
			if (!node?.deletedAt) {
				failed.push({ id, reason: "项目不在回收站中" });
				continue;
			}
			try {
				const restoredItem = await db.transaction<
					| { ok: false; reason: string }
					| { ok: true; id: string; name: string; parentId: string | null }
				>(async (tx) => {
					let parentId = node.originalParentId ?? node.parentId ?? null;
					if (parentId) {
						const parent = await getNodeById(tx, parentId);
						if (!parent || parent.deletedAt || parent.type !== "folder") {
							parentId = null;
						}
					}

					const siblings = await getActiveChildren(tx, parentId);
					const clash = siblings.some(
						(row) => row.nameNormalized === node.nameNormalized,
					);
					let finalName = node.name;
					if (clash) {
						if (conflictPolicy !== "suffix") {
							return { ok: false, reason: "目标目录存在同名项目" };
						}
						const existingSet = new Set(
							siblings.map((row) => row.nameNormalized),
						);
						finalName = appendUniqueSuffix(node.name, existingSet);
					}
					const { normalized } = validateNodeName(finalName);
					const timestamp = now();

					const subtree = await collectSubtreeIds(tx, [id]);
					await tx
						.update(driveNodes)
						.set({
							deletedAt: null,
							trashBatchId: null,
							originalParentId: null,
							parentId,
							parentKey: parentId ?? "root",
							name: finalName,
							nameNormalized: normalized,
							...actorPatch(input),
							updatedAt: timestamp,
						})
						.where(eq(driveNodes.id, id));

					const descendants = subtree.filter((value) => value !== id);
					if (descendants.length > 0) {
						await tx
							.update(driveNodes)
							.set({
								deletedAt: null,
								trashBatchId: null,
								originalParentId: null,
								updatedAt: timestamp,
							})
							.where(inArray(driveNodes.id, descendants));
					}

					return { ok: true, id, name: finalName, parentId };
				});

				if (!restoredItem.ok) {
					failed.push({ id, reason: restoredItem.reason });
				} else {
					restored.push({
						id: restoredItem.id,
						name: restoredItem.name,
						parentId: restoredItem.parentId,
					});
				}
			} catch (error) {
				failed.push({
					id,
					reason: error instanceof Error ? error.message : String(error),
				});
			}
		}

		return { restored, failed };
	}

	async function purgeInternal(rootIds: string[]): Promise<PurgeResult> {
		const uniqueIds = [...new Set(rootIds)];
		if (!uniqueIds.length) {
			return { purgedCount: 0, purgedNodeIds: [], deletedObjects: [] };
		}

		// 仅允许彻底清除已进入回收站且实际存在的节点，活跃节点与不存在的 ID 一律忽略
		const existingTrashedRoots = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(
				and(inArray(driveNodes.id, uniqueIds), isNotNull(driveNodes.deletedAt)),
			);
		const validRootIds = existingTrashedRoots.map((row) => row.id);
		if (!validRootIds.length) {
			return { purgedCount: 0, purgedNodeIds: [], deletedObjects: [] };
		}

		const { allNodeIds, orphanObjects } = await db.transaction(async (tx) => {
			const subtreeIds = await collectSubtreeIds(tx, validRootIds);
			if (!subtreeIds.length) {
				return {
					allNodeIds: [] as string[],
					orphanObjects: [] as Array<{
						connectionId: string;
						objectKey: string;
					}>,
				};
			}
			const purgingSet = new Set(subtreeIds);

			const placements = await tx
				.select()
				.from(objectPlacements)
				.where(inArray(objectPlacements.nodeId, subtreeIds));

			// 按 (connectionId, objectKey) 去重，避免批内重复删除
			const uniqueObjects = new Map<
				string,
				{ connectionId: string; objectKey: string }
			>();
			for (const placement of placements) {
				const composite = `${placement.connectionId}\0${placement.objectKey}`;
				if (!uniqueObjects.has(composite)) {
					uniqueObjects.set(composite, {
						connectionId: placement.connectionId,
						objectKey: placement.objectKey,
					});
				}
			}

			const orphans: Array<{ connectionId: string; objectKey: string }> = [];
			for (const candidate of uniqueObjects.values()) {
				const refs = await tx
					.select({ nodeId: objectPlacements.nodeId })
					.from(objectPlacements)
					.where(
						and(
							eq(objectPlacements.connectionId, candidate.connectionId),
							eq(objectPlacements.objectKey, candidate.objectKey),
						),
					);
				const hasRemainingRef = refs.some((row) => !purgingSet.has(row.nodeId));
				if (!hasRemainingRef) {
					orphans.push(candidate);
				}
			}

			await tx.delete(shareLinks).where(inArray(shareLinks.nodeId, subtreeIds));
			await tx
				.delete(adminFavorites)
				.where(inArray(adminFavorites.nodeId, subtreeIds));
			await tx
				.delete(adminRecentItems)
				.where(inArray(adminRecentItems.nodeId, subtreeIds));
			await tx
				.delete(objectPlacements)
				.where(inArray(objectPlacements.nodeId, subtreeIds));
			await tx.delete(driveNodes).where(inArray(driveNodes.id, subtreeIds));

			return { allNodeIds: subtreeIds, orphanObjects: orphans };
		});

		if (!allNodeIds.length) {
			return { purgedCount: 0, purgedNodeIds: [], deletedObjects: [] };
		}

		// 仅在数据库事务提交成功后再尽力清理孤立物理对象与缩略图
		const deletedObjects: Array<{ connectionId: string; objectKey: string }> =
			[];
		for (const { connectionId, objectKey } of orphanObjects) {
			try {
				const connection = await getConnectionById(db, connectionId);
				if (!connection) continue;
				const adapter = storage.adapterFor(connection);
				await adapter.deleteObject(objectKey);
				deletedObjects.push({ connectionId, objectKey });
			} catch (error) {
				console.error(
					"[file-space] 删除物理对象失败",
					error instanceof Error ? error.message : String(error),
				);
			}
		}

		for (const nodeId of allNodeIds) {
			try {
				await storage.removeThumbnail(nodeId);
			} catch (error) {
				console.error(
					"[file-space] 删除缩略图失败",
					error instanceof Error ? error.message : String(error),
				);
			}
		}

		return {
			purgedCount: allNodeIds.length,
			purgedNodeIds: allNodeIds,
			deletedObjects,
		};
	}

	async function purge(input: PurgeInput): Promise<PurgeResult> {
		await assertWritable();
		return purgeInternal(input.nodeIds);
	}

	async function emptyTrash(): Promise<PurgeResult> {
		await assertWritable();
		const deletedRows = await db
			.select({ id: driveNodes.id, parentId: driveNodes.parentId })
			.from(driveNodes)
			.where(isNotNull(driveNodes.deletedAt));
		if (!deletedRows.length) {
			return { purgedCount: 0, purgedNodeIds: [], deletedObjects: [] };
		}
		const deletedIds = new Set(deletedRows.map((row) => row.id));
		const rootIds = deletedRows
			.filter((row) => !row.parentId || !deletedIds.has(row.parentId))
			.map((row) => row.id);
		return purgeInternal(rootIds);
	}

	return {
		isWritable,
		createFolder,
		ensureFolderPath,
		commitFile,
		rename,
		move,
		copy,
		moveToTrash,
		restoreFromTrash,
		purge,
		emptyTrash,
	};
}

export type FileSpace = ReturnType<typeof createFileSpace>;
