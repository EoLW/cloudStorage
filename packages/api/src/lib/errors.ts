import { ORPCError } from "@orpc/server";

type ErrorData = Record<string, unknown>;

/**
 * 领域错误码到 HTTP 状态的唯一共享表。
 * WebDAV 协议入口与文件数据面都查这张表；表外的码（含未知码、空码、上传专属稳定码）统一落到 500。
 */
export const DOMAIN_ERROR_STATUS = {
	BAD_REQUEST: 400,
	UNAUTHORIZED: 401,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	CONFLICT: 409,
	GONE: 410,
	TOO_MANY_REQUESTS: 429,
	INTERNAL_SERVER_ERROR: 500,
} as const;

/** 查询领域错误对应的 HTTP 状态；未知/无映射（含原型链上的键）统一返回 500。 */
export function httpStatusForDomainError(code: string): number {
	if (!Object.hasOwn(DOMAIN_ERROR_STATUS, code)) return 500;
	return DOMAIN_ERROR_STATUS[code as keyof typeof DOMAIN_ERROR_STATUS];
}

export function badRequest(message: string, data?: ErrorData) {
	return new ORPCError("BAD_REQUEST", { message, data });
}

export function unauthorized(message = "请先登录") {
	return new ORPCError("UNAUTHORIZED", { message });
}

export function forbidden(message = "没有权限执行此操作", data?: ErrorData) {
	return new ORPCError("FORBIDDEN", { message, data });
}

export function notFound(message = "资源不存在", data?: ErrorData) {
	return new ORPCError("NOT_FOUND", { message, data });
}

export function conflict(message = "操作存在冲突", data?: ErrorData) {
	return new ORPCError("CONFLICT", { message, data });
}

/** 资源已删除（410）：仅用于能明确区分「存在但已软删」与「不存在」的入口。 */
export function gone(message = "资源已删除", data?: ErrorData) {
	return new ORPCError("GONE", { message, data });
}

export function tooManyRequests(message = "请求过于频繁，请稍后再试") {
	return new ORPCError("TOO_MANY_REQUESTS", { message });
}

export function internalError(message = "服务器处理请求失败") {
	return new ORPCError("INTERNAL_SERVER_ERROR", { message });
}

export function isClientDomainError(error: unknown): error is Error {
	return (
		error instanceof ORPCError && httpStatusForDomainError(error.code) < 500
	);
}

export function diagnosticMessage(error: unknown, fallback: string): string {
	if (error instanceof ORPCError) return error.message;
	if (error instanceof Error && error.message)
		return `${fallback}：${error.message}`;
	return fallback;
}
