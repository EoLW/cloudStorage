/** 归档任务模块对外暴露的稳定错误码；适配器据此映射 oRPC / HTTP 错误。 */
export const ARCHIVE_ERROR_CODES = [
	"task_not_found",
	"node_not_found",
	"invalid_name",
	"invalid_source",
	"read_only",
	"status_not_allowed",
	"queue_unavailable",
	"create_failed",
] as const;

export type ArchiveErrorCode = (typeof ARCHIVE_ERROR_CODES)[number];

export class ArchiveError extends Error {
	readonly code: ArchiveErrorCode;

	constructor(code: ArchiveErrorCode, message: string) {
		super(message);
		this.name = "ArchiveError";
		this.code = code;
	}
}

export function isArchiveError(error: unknown): error is ArchiveError {
	return error instanceof ArchiveError;
}
