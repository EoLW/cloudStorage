import type { ArchiveTaskRow, Database } from "@cloudstorage/db";
import type { QueuePort, StorageService } from "../context";

import { cancel, createExtract, createZip, retry } from "./commands";
import { executeArchiveTask } from "./execute";

export {
	ARCHIVE_ERROR_CODES,
	ArchiveError,
	type ArchiveErrorCode,
	isArchiveError,
} from "./errors";

export type ArchiveTaskModuleDeps = {
	db: Database;
	storage: StorageService;
	queue: QueuePort;
	now: () => Date;
};

export type ArchiveTaskModule = {
	createZip(input: {
		userId: string;
		nodeIds: string[];
		name?: string | null;
	}): Promise<ArchiveTaskRow>;
	createExtract(input: {
		userId: string;
		nodeId: string;
	}): Promise<ArchiveTaskRow>;
	cancel(input: { taskId: string; userId: string }): Promise<ArchiveTaskRow>;
	retry(input: { taskId: string; userId: string }): Promise<ArchiveTaskRow>;
	execute(taskId: string): Promise<ArchiveTaskRow | null>;
};

/**
 * 归档任务深模块：创建、取消、重试、入队与整任务执行由这里判定。
 * 路由与后台执行适配器只做协议与框架适配，不直接写任务表或入队。
 */
export function createArchiveTaskModule(
	deps: ArchiveTaskModuleDeps,
): ArchiveTaskModule {
	return {
		createZip: (input) => createZip(deps, input),
		createExtract: (input) => createExtract(deps, input),
		cancel: (input) => cancel(deps, input),
		retry: (input) => retry(deps, input),
		execute: (taskId) => executeArchiveTask(deps, taskId),
	};
}
