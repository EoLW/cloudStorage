/** 同步任务模块对外暴露的稳定错误码；适配器据此映射 oRPC / HTTP 错误。 */
export const SYNC_ERROR_CODES = [
	"task_not_found",
	"connection_not_found",
	"invalid_connection",
	"status_not_allowed",
	"queue_unavailable",
] as const;

export type SyncErrorCode = (typeof SYNC_ERROR_CODES)[number];

export class SyncError extends Error {
	readonly code: SyncErrorCode;

	constructor(code: SyncErrorCode, message: string) {
		super(message);
		this.name = "SyncError";
		this.code = code;
	}
}

export function isSyncError(error: unknown): error is SyncError {
	return error instanceof SyncError;
}
