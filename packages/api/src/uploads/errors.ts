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

/** 控制面错误体里携带稳定上传码的字段名；客户端按同一个字段读取。 */
export const UPLOAD_CODE_FIELD = "uploadCode" as const;

export type UploadErrorData = { [UPLOAD_CODE_FIELD]: UploadErrorCode };

/** 写侧 helper：所有控制面上传错误都经由它生成 data，避免字段名漂移。 */
export function uploadErrorData(code: UploadErrorCode): UploadErrorData {
	return { [UPLOAD_CODE_FIELD]: code };
}

/** 读侧 helper：从任意错误 data 里取稳定上传码，未知结构返回 null。 */
export function readUploadErrorCode(data: unknown): UploadErrorCode | null {
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const value = (data as Record<string, unknown>)[UPLOAD_CODE_FIELD];
	if (typeof value !== "string") return null;
	return (UPLOAD_ERROR_CODES as readonly string[]).includes(value)
		? (value as UploadErrorCode)
		: null;
}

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
