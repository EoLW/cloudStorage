import type { Readable } from "node:stream";

import type { Database, DriveNodeRow } from "@cloudstorage/db";
import type { GetObjectResult, ObjectStat } from "@cloudstorage/storage";
import { ZipArchive } from "archiver";

import type { StorageService } from "../context";
import { readObjectByKey, statObjectByKey } from "./content";
import { isObjectError, ObjectError } from "./errors";
import { findActivePlacement } from "./placement";
import {
	type SubtreeRoot,
	type SubtreeWalkSkip,
	walkSubtreeEntries,
} from "./subtree";

export type PackZipSkippedReason =
	| "node_missing"
	| "deleted"
	| "placement_missing";

export type PackZipRoot = {
	id: string;
	/** ZIP 内根显示名：文件根作为条目名，文件夹根作为子路径前缀；省略时用节点自身 name。 */
	name?: string;
	/** 文件夹根是否显式写入 `<name>/` 目录条目（数据面为 true；归档任务为 false）。 */
	includeDirectoryEntry?: boolean;
};

export type PackZipSkipped = {
	id: string | null;
	path: string | null;
	reason: PackZipSkippedReason;
};

export type PackZipProgress = {
	processed: number;
	total: number;
	path: string;
};

export type PackZipInput = {
	roots: PackZipRoot[];
	shouldContinue?: () => Promise<boolean> | boolean;
	onProgress?: (event: PackZipProgress) => void | Promise<void>;
	onSkipped?: (entry: PackZipSkipped) => void;
};

type FileCandidate = {
	node: DriveNodeRow;
	path: string;
	connectionId: string;
	objectKey: string;
};

function wrapReadError(error: unknown): ObjectError {
	if (isObjectError(error)) return error;
	const message = error instanceof Error ? error.message : String(error);
	return new ObjectError("object_read_failed", `对象读取失败：${message}`);
}

function asError(error: unknown): Error {
	if (error instanceof Error) return error;
	return new Error(String(error));
}

/**
 * 唯一 ZIP 打包实现。
 *
 * 收集阶段（返回流之前）：按根顺序 + DFS 收集条目并解析放置；根缺失/已删、已删除子节点
 * （不下钻）与无活跃放置的文件通过 onSkipped 报告并跳过，跳过项计入 total/processed。
 * 进入打包的条目先 statObjectByKey 预检：对象不存在或适配器 stat 失败直接 reject
 * object_read_failed（已由 statObjectByKey 包装）；数据库/连接/适配器初始化等普通错误原样上抛，
 * 不返回流也不触发 onProgress。
 *
 * 打包阶段（返回流之后）：每个条目边界（含目录条）先调用 shouldContinue，返回 false 时
 * 中止并让流以 pack_aborted 报错；文件流读取失败同样中止并以 object_read_failed 报错。
 * 每个入包文件条目处理完后调用 onProgress；目录条不计入 total/processed。
 * 名称与顺序保持现状：includeDirectoryEntry 为 true 时文件夹根先写 `<rootName>/` 空目录条，
 * 所有目录条按根顺序先于文件条；文件条按根顺序 + DFS；根文件条目名为根显示名。
 */
export async function packZip(
	db: Database,
	storage: StorageService,
	input: PackZipInput,
): Promise<Readable> {
	const roots = input.roots ?? [];
	const rootSpecs: SubtreeRoot[] = roots.map((root) => ({
		id: root.id,
		name: root.name,
	}));

	let skippedCount = 0;
	const reportSkip = (entry: PackZipSkipped) => {
		skippedCount += 1;
		input.onSkipped?.(entry);
	};

	const walked = await walkSubtreeEntries(db, rootSpecs, {
		dedupeAcrossRoots: false,
		onSkip: (entry: SubtreeWalkSkip) => {
			reportSkip({ id: entry.id, path: entry.path, reason: entry.reason });
		},
	});

	const directoryEntries: string[] = [];
	const rawFiles: { node: DriveNodeRow; path: string }[] = [];
	for (const entry of walked) {
		if (entry.isRoot && entry.node.type === "folder") {
			if (roots[entry.rootIndex]?.includeDirectoryEntry) {
				directoryEntries.push(`${entry.path}/`);
			}
			continue;
		}
		if (entry.node.type === "file") {
			rawFiles.push({ node: entry.node, path: entry.path });
		}
	}

	const files: FileCandidate[] = [];
	for (const raw of rawFiles) {
		const found = await findActivePlacement(db, raw.node.id);
		if (!found) {
			reportSkip({
				id: raw.node.id,
				path: raw.path,
				reason: "placement_missing",
			});
			continue;
		}
		files.push({
			node: raw.node,
			path: raw.path,
			connectionId: found.connection.id,
			objectKey: found.placement.objectKey,
		});
	}

	// 预检在返回流之前完成：数据面据此在发响应前把读取失败映射为 500。
	// statObjectByKey 已自行包装适配器错误；普通 DB/连接/适配器初始化错误不在这里吞成读取失败。
	for (const file of files) {
		const stat: ObjectStat | null = await statObjectByKey(
			db,
			storage,
			file.connectionId,
			file.objectKey,
		);
		if (!stat) {
			throw new ObjectError(
				"object_read_failed",
				`对象不存在：${file.objectKey}`,
			);
		}
	}

	const total = files.length + skippedCount;
	let processed = skippedCount;
	const archive = new ZipArchive({ zlib: { level: 6 } });

	let failed: Error | null = null;
	let completed = false;
	let activeSource: Readable | null = null;

	const fail = (error: unknown): void => {
		if (failed || completed) return;
		const normalized = asError(error);
		failed = normalized;
		activeSource?.destroy();
		try {
			archive.abort();
		} catch {
			// 中止清理失败不影响对外错误。
		}
		if (!archive.destroyed) archive.destroy(normalized);
	};

	// archiver 自身抛出的错误：消费方仍通过流收到原错误，这里只负责中止与清理。
	archive.on("error", (error: unknown) => {
		if (failed || completed) return;
		failed = asError(error);
		activeSource?.destroy();
		try {
			archive.abort();
		} catch {
			// 同上。
		}
		if (!archive.destroyed) archive.destroy();
	});

	const appendAndWait = (
		source: Buffer | Readable,
		name: string,
	): Promise<void> => {
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const isStream = !Buffer.isBuffer(source);
			const cleanup = () => {
				if (settled) return;
				settled = true;
				archive.off("entry", onEntry);
				archive.off("error", onArchiveError);
				archive.off("close", onClose);
				if (isStream) (source as Readable).off("error", onSourceError);
			};
			const onEntry = () => {
				cleanup();
				resolve();
			};
			const onArchiveError = (error: unknown) => {
				cleanup();
				reject(asError(error));
			};
			const onSourceError = (error: unknown) => {
				cleanup();
				reject(wrapReadError(error));
			};
			const onClose = () => {
				cleanup();
				reject(new ObjectError("object_read_failed", "归档流在完成前被关闭"));
			};
			archive.once("entry", onEntry);
			archive.on("error", onArchiveError);
			archive.once("close", onClose);
			if (isStream) (source as Readable).once("error", onSourceError);
			archive.append(source, { name });
		});
	};

	async function run(): Promise<void> {
		try {
			for (const directoryName of directoryEntries) {
				if (failed || archive.destroyed) return;
				const proceed = input.shouldContinue
					? await input.shouldContinue()
					: true;
				if (failed || archive.destroyed) return;
				if (!proceed) {
					fail(new ObjectError("pack_aborted", "打包已中止"));
					return;
				}
				await appendAndWait(Buffer.alloc(0), directoryName);
			}
			for (const file of files) {
				if (failed || archive.destroyed) return;
				const proceed = input.shouldContinue
					? await input.shouldContinue()
					: true;
				if (failed || archive.destroyed) return;
				if (!proceed) {
					fail(new ObjectError("pack_aborted", "打包已中止"));
					return;
				}
				let object: GetObjectResult;
				try {
					object = await readObjectByKey(
						db,
						storage,
						file.connectionId,
						file.objectKey,
					);
				} catch (error) {
					// readObjectByKey 已包装适配器读取错误；DB/连接等普通错误保持原样上抛。
					fail(error);
					return;
				}
				if (failed || archive.destroyed) {
					object.stream.destroy();
					return;
				}
				activeSource = object.stream;
				try {
					await appendAndWait(object.stream, file.path);
				} finally {
					activeSource = null;
				}
				processed += 1;
				await input.onProgress?.({
					processed,
					total,
					path: file.path,
				});
			}
			if (failed || archive.destroyed) return;
			await archive.finalize();
			completed = true;
		} catch (error) {
			fail(error);
		}
	}

	// 返回流之后再启动打包，保证消费方有机会先挂上 error 监听。
	setImmediate(() => {
		void run();
	});

	return archive;
}
