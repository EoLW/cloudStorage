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
 * 把写方法抛出的领域错误映射为纯文本响应，语义与迁移前的 mapOrpcErrorToResponse 一致：
 * BAD_REQUEST 400 / UNAUTHORIZED 401 challenge / FORBIDDEN 403 / NOT_FOUND 404 /
 * CONFLICT 409 / TOO_MANY_REQUESTS 429 / 其他 ORPC 与未知错误 500。
 * 工单 07 会改为共享状态表，本工单保持现行为。
 */
export function mapOrpcErrorToResponse(error: unknown): Response {
	if (error instanceof ORPCError) {
		switch (error.code) {
			case "BAD_REQUEST":
				return textResponse(error.message, 400);
			case "UNAUTHORIZED":
				return unauthorizedResponse();
			case "FORBIDDEN":
				return textResponse(error.message, 403);
			case "NOT_FOUND":
				return textResponse(error.message, 404);
			case "CONFLICT":
				return textResponse(error.message, 409);
			case "TOO_MANY_REQUESTS":
				return textResponse(error.message, 429);
			default:
				return textResponse(error.message || "服务器内部错误", 500);
		}
	}
	return textResponse(
		error instanceof Error && error.message ? error.message : "服务器内部错误",
		500,
	);
}
