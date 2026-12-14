import type { Readable } from "node:stream";
import type {
	Database,
	DriveNodeRow,
	ObjectPlacementRow,
	StorageConnectionRow,
} from "@cloudstorage/db";
import type {
	ByteSource,
	GetObjectResult,
	ObjectRange,
	ObjectStat,
} from "@cloudstorage/storage";

import type { StorageService } from "../context";

import {
	hashStream,
	readObject,
	readObjectByKey,
	statFile,
	statObjectByKey,
	writeObject,
} from "./content";
import {
	type ActiveFilePlacement,
	findActivePlacement,
	listActiveFilePlacements,
	type ObjectPlacementWithConnection,
	type ResolvedFile,
	resolveFile,
} from "./placement";
import {
	collectNodeIds,
	collectPathEntries,
	type SubtreeEntry,
	type SubtreeNodeIdsOptions,
} from "./subtree";
import {
	type EnsureTargetPlacementInput,
	ensureTargetPlacement,
} from "./sync-placement";
import {
	generateThumbnail,
	isThumbnailEligible,
	type ThumbnailResult,
	thumbnailPathFor,
} from "./thumbnail";
import { type PackZipInput, packZip } from "./zip";

export {
	isObjectError,
	OBJECT_ERROR_CODES,
	ObjectError,
	type ObjectErrorCode,
} from "./errors";
export { collectSubtreeNodeIds } from "./subtree";
export type {
	ThumbnailResult,
	ThumbnailSkipReason,
} from "./thumbnail";
export { isThumbnailEligible, thumbnailPathFor } from "./thumbnail";
export type {
	PackZipInput,
	PackZipProgress,
	PackZipRoot,
	PackZipSkipped,
	PackZipSkippedReason,
} from "./zip";

export type ObjectModuleDeps = {
	db: Database;
	storage: StorageService;
	now?: () => Date;
};

export type ObjectModule = {
	// 放置定位
	findActivePlacement(
		nodeId: string,
	): Promise<ObjectPlacementWithConnection | null>;
	listActiveFilePlacements(
		connectionId: string,
	): Promise<ActiveFilePlacement[]>;
	resolveFile(nodeId: string): Promise<ResolvedFile>;
	statFile(nodeId: string): Promise<
		ResolvedFile & {
			stat: ObjectStat | null;
		}
	>;
	// 内容读取/写入/哈希
	readObject(
		nodeId: string,
		range?: ObjectRange,
	): Promise<ResolvedFile & { object: GetObjectResult }>;
	statObjectByKey(
		connectionId: string,
		objectKey: string,
	): Promise<ObjectStat | null>;
	readObjectByKey(
		connectionId: string,
		objectKey: string,
		range?: ObjectRange,
	): Promise<GetObjectResult>;
	writeObject(input: {
		connectionId: string;
		objectKey: string;
		body: ByteSource;
		contentType?: string | null;
		contentLength?: number | null;
	}): Promise<{ size: number; checksum: string }>;
	hashStream(stream: Readable): Promise<string>;
	// 子树遍历（唯一实现）
	collectPathEntries(rootIds: string[]): Promise<SubtreeEntry[]>;
	collectNodeIds(
		rootIds: string[],
		options?: SubtreeNodeIdsOptions,
	): Promise<string[]>;
	// ZIP 打包（唯一实现）
	packZip(input: PackZipInput): Promise<Readable>;
	// 缩略图（资格、路径、生成）
	isThumbnailEligible(mimeType: string | null | undefined): boolean;
	thumbnailPath(nodeId: string): string;
	generateThumbnail(nodeId: string): Promise<ThumbnailResult>;
	// 同步执行时的目标对象放置登记
	ensureTargetPlacement(
		input: EnsureTargetPlacementInput,
	): Promise<"created" | "existing">;
};

export function createObjectModule(deps: ObjectModuleDeps): ObjectModule {
	const { db, storage } = deps;
	const now = deps.now ?? (() => new Date());
	return {
		findActivePlacement: (nodeId) => findActivePlacement(db, nodeId),
		listActiveFilePlacements: (connectionId) =>
			listActiveFilePlacements(db, connectionId),
		resolveFile: (nodeId) => resolveFile(db, nodeId),
		statFile: (nodeId) => statFile(db, storage, nodeId),
		readObject: (nodeId, range) => readObject(db, storage, nodeId, range),
		statObjectByKey: (connectionId, objectKey) =>
			statObjectByKey(db, storage, connectionId, objectKey),
		readObjectByKey: (connectionId, objectKey, range) =>
			readObjectByKey(db, storage, connectionId, objectKey, range),
		writeObject: (input) => writeObject(db, storage, input),
		hashStream,
		collectPathEntries: (rootIds) => collectPathEntries(db, rootIds),
		collectNodeIds: (rootIds, options) => collectNodeIds(db, rootIds, options),
		packZip: (input) => packZip(db, storage, input),
		isThumbnailEligible,
		thumbnailPath: (nodeId) => thumbnailPathFor(storage.rootDir, nodeId),
		generateThumbnail: (nodeId) => generateThumbnail(db, storage, nodeId),
		ensureTargetPlacement: (input) => ensureTargetPlacement(db, input, now),
	};
}

export type {
	ActiveFilePlacement,
	DriveNodeRow,
	ObjectPlacementRow,
	ResolvedFile,
	StorageConnectionRow,
	SubtreeEntry,
};
