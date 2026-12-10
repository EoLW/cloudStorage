/**
 * 上传数据面的线缆契约：分片请求头与稳定错误码。
 * 服务端的错误词汇是固定的一小组码，客户端据此分支，不再猜错误形状。
 */

/** 分片请求携带租约标识的请求头；服务端据此判定写入者。 */
export const UPLOAD_LEASE_HEADER = "x-upload-lease";

/**
 * 客户端认识的稳定错误码，是 `packages/api/src/uploads/errors.ts` 的副本：
 * 浏览器端不打包服务端代码，服务端新增或改名时这里手工同步。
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

const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set(UPLOAD_ERROR_CODES);

function readErrorBody(raw: string): Record<string, unknown> | null {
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
	return body as Record<string, unknown>;
}

/** 数据面错误体的可读解析结果：稳定码 + 服务端给的中文原因。 */
export type UploadErrorBody = {
	code: UploadErrorCode;
	/** 非空字符串才保留；缺失、空白或非字符串时为 null。 */
	message: string | null;
};

/**
 * 从数据面错误体里同时取出错误码与可读 message。只认 `{ error, message }` 形状；
 * 不是 JSON、结构不符或码未知时返回 null，调用方按响应原文兜底。
 */
export function parseUploadErrorBody(raw: string): UploadErrorBody | null {
	const body = readErrorBody(raw);
	if (!body) {
		return null;
	}
	const { error, message } = body;
	if (typeof error !== "string" || !KNOWN_ERROR_CODES.has(error)) {
		return null;
	}
	const text = typeof message === "string" ? message.trim() : "";
	return {
		code: error as UploadErrorCode,
		message: text.length > 0 ? text : null,
	};
}

/**
 * 从数据面错误体里取出错误码。只认 `{ error, message }` 形状；
 * 不是 JSON、结构不符或码未知时返回 null，调用方按响应原文兜底。
 */
export function parseUploadErrorCode(raw: string): UploadErrorCode | null {
	return parseUploadErrorBody(raw)?.code ?? null;
}

/** 分片请求的失败；`code` 是服务端给出的类别，供上层决定重取租约、对齐游标还是从头重传。 */
export class UploadRequestError extends Error {
	readonly code: UploadErrorCode | null;

	constructor(code: UploadErrorCode | null, message: string) {
		super(message);
		this.name = "UploadRequestError";
		this.code = code;
	}
}

/**
 * 从控制面 ORPCError（`data.uploadCode`）或数据面 UploadRequestError 里取稳定码。
 * 配额、账本、租约等分支只认码，不再匹配中文提示文案。
 */
export function readUploadErrorCode(error: unknown): UploadErrorCode | null {
	if (error instanceof UploadRequestError) return error.code;
	if (!error || typeof error !== "object") return null;
	const data = (error as { data?: unknown }).data;
	if (!data || typeof data !== "object" || Array.isArray(data)) return null;
	const value = (data as { uploadCode?: unknown }).uploadCode;
	if (typeof value !== "string" || !KNOWN_ERROR_CODES.has(value)) return null;
	return value as UploadErrorCode;
}
