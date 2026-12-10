/** 上传任务模块对外暴露的稳定错误码；适配器据此映射 HTTP 状态码。 */
export const UPLOAD_ERROR_CODES = [
	"task_not_found",
	"forbidden",
	"status_not_allowed",
	"lease_lost",
	"offset_conflict",
	"temp_missing",
	"read_only",
	"quota_exceeded",
	"invalid_part",
] as const;

export type UploadErrorCode = (typeof UPLOAD_ERROR_CODES)[number];

export class UploadError extends Error {
	readonly code: UploadErrorCode;

	constructor(code: UploadErrorCode, message: string) {
		super(message);
		this.name = "UploadError";
		this.code = code;
	}
}

export function isUploadError(error: unknown): error is UploadError {
	return error instanceof UploadError;
}
