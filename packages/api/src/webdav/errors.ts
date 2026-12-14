import { httpStatusForDomainError } from "@cloudstorage/api/lib/errors";
import { ORPCError } from "@orpc/server";

/** 与 Hono c.text 的输出保持逐字节一致（Content-Type 含空格、UTF-8 大写）。 */
const TEXT_CONTENT_TYPE = "text/plain; charset=UTF-8";
const UNAUTHORIZED_CONTENT_TYPE = "text/plain; charset=utf-8";
const UNAUTHORIZED_BODY = "需要 WebDAV 认证";
const UNAUTHORIZED_CHALLENGE =
	'Basic realm="CloudStorage WebDAV", charset="UTF-8"';

export function textResponse(body: string, status: number): Response {
	return new Response(body, {
		status,
		headers: { "Content-Type": TEXT_CONTENT_TYPE },
	});
}

/**
 * 认证挑战响应：401 + WWW-Authenticate + 固定正文。
 * 与接入层认证失败时的响应逐字节一致（注意此处 Content-Type 为小写 utf-8）。
 */
export function unauthorizedResponse(): Response {
	return new Response(UNAUTHORIZED_BODY, {
		status: 401,
		headers: {
			"WWW-Authenticate": UNAUTHORIZED_CHALLENGE,
			"Content-Type": UNAUTHORIZED_CONTENT_TYPE,
		},
	});
}

/**
 * 把写方法抛出的领域错误映射为纯文本响应：状态码查共享领域错误表
 * （BAD_REQUEST 400 / FORBIDDEN 403 / NOT_FOUND 404 / CONFLICT 409 / GONE 410 /
 * TOO_MANY_REQUESTS 429 / 其他 ORPC 与未知错误 500）。
 * UNAUTHORIZED 保留认证挑战语义（401 + WWW-Authenticate + 固定正文），不纯文本化。
 * 响应体仍为纯文本 error.message（空则 "服务器内部错误"）；非 ORPC 错误统一 500。
 */
export function mapOrpcErrorToResponse(error: unknown): Response {
	if (error instanceof ORPCError) {
		if (error.code === "UNAUTHORIZED") return unauthorizedResponse();
		return textResponse(
			error.message || "服务器内部错误",
			httpStatusForDomainError(error.code),
		);
	}
	return textResponse(
		error instanceof Error && error.message ? error.message : "服务器内部错误",
		500,
	);
}
