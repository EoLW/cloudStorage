import { ORPCError } from "@orpc/server";

type ErrorData = Record<string, unknown>;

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

export function tooManyRequests(message = "请求过于频繁，请稍后再试") {
	return new ORPCError("TOO_MANY_REQUESTS", { message });
}

export function internalError(message = "服务器处理请求失败") {
	return new ORPCError("INTERNAL_SERVER_ERROR", { message });
}

export function diagnosticMessage(error: unknown, fallback: string): string {
	if (error instanceof ORPCError) return error.message;
	if (error instanceof Error && error.message)
		return `${fallback}：${error.message}`;
	return fallback;
}
