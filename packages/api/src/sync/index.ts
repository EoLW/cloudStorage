import type { Database, SyncTaskRow } from "@cloudstorage/db";

import type { QueuePort, StorageService } from "../context";
import { cancel, pause, resume, retryFailed, start } from "./commands";
import { executeSyncTask } from "./execute";

export {
	isSyncError,
	SYNC_ERROR_CODES,
	SyncError,
	type SyncErrorCode,
} from "./errors";

export type SyncTaskModuleDeps = {
	db: Database;
	storage: StorageService;
	queue: QueuePort;
	now: () => Date;
};

export type SyncTaskModule = {
	start(input: {
		sourceConnectionId: string;
		targetConnectionId: string;
		createdById?: string | null;
	}): Promise<SyncTaskRow>;
	pause(input: { taskId: string }): Promise<SyncTaskRow>;
	resume(input: { taskId: string }): Promise<SyncTaskRow>;
	cancel(input: { taskId: string }): Promise<SyncTaskRow>;
	retryFailed(input: { taskId: string }): Promise<SyncTaskRow>;
	execute(taskId: string): Promise<SyncTaskRow | null>;
};

/**
 * 同步任务深模块：创建、暂停、恢复、取消、失败项重试、入队与整任务执行由这里判定。
 * 路由与后台执行适配器只做协议与框架适配，不直接写同步任务/条目表或入队。
 */
export function createSyncTaskModule(deps: SyncTaskModuleDeps): SyncTaskModule {
	return {
		start: (input) => start(deps, input),
		pause: (input) => pause(deps, input),
		resume: (input) => resume(deps, input),
		cancel: (input) => cancel(deps, input),
		retryFailed: (input) => retryFailed(deps, input),
		execute: (taskId) => executeSyncTask(deps, taskId),
	};
}
