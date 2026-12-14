/** 对象模块对外暴露的稳定错误码；适配器据此映射 HTTP 状态码或任务错误。 */
export const OBJECT_ERROR_CODES = [
	"node_not_found",
	"node_deleted",
	"not_a_file",
	"placement_missing",
	"object_read_failed",
	"object_write_failed",
	"pack_aborted",
] as const;

export type ObjectErrorCode = (typeof OBJECT_ERROR_CODES)[number];

export class ObjectError extends Error {
	readonly code: ObjectErrorCode;

	constructor(code: ObjectErrorCode, message: string) {
		super(message);
		this.name = "ObjectError";
		this.code = code;
	}
}

export function isObjectError(error: unknown): error is ObjectError {
	return error instanceof ObjectError;
}
