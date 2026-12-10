/**
 * 上传数据面的线缆契约：分片请求头与稳定错误码。
 * 服务端的错误词汇是固定的一小组码，客户端据此分支，不再猜错误形状。
 */

/** 分片请求携带租约标识的请求头；服务端据此判定写入者。 */
export const UPLOAD_LEASE_HEADER = "x-upload-lease";

/**
 * 客户端认识的稳定错误码，与 `packages/api/src/uploads/errors.ts` 一一对应。
 * 这里保留一份字面量而不是从服务端模块导入：浏览器端不打包服务端代码，
 * 两边是否漂移由 `apps/web/tests/upload-protocol.test.ts` 的契约用例守住。
 */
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

export type UploadErrorBody = {
	code: UploadErrorCode;
	message: string;
};

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(UPLOAD_ERROR_CODES);

/**
 * 解析数据面错误体。只认「已知错误码 + 可读消息」的 JSON；
 * 不是 JSON、结构不符或码未知时返回 null，调用方退回响应原文。
 */
export function parseUploadErrorBody(raw: string): UploadErrorBody | null {
	if (!raw) {
		return null;
	}
	let body: unknown;
	try {
		body = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return null;
	}
	const { error, message } = body as { error?: unknown; message?: unknown };
	if (typeof error !== "string" || !KNOWN_ERROR_CODES.has(error)) {
		return null;
	}
	return {
		code: error as UploadErrorCode,
		message: typeof message === "string" && message.trim() ? message : raw,
	};
}

/** 分片请求的失败，携带环境给出的类别，供上层决定重取租约、对齐游标还是从头重传。 */
export class UploadRequestError extends Error {
	readonly status: number;
	readonly code: UploadErrorCode | null;

	constructor(status: number, code: UploadErrorCode | null, message: string) {
		super(message);
		this.name = "UploadRequestError";
		this.status = status;
		this.code = code;
	}
}
