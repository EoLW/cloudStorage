import { AI_ERROR_CODES, isAiError } from "../ai";
import { isClientDomainError } from "../lib/errors";

export class McpToolError extends Error {}

function publicMessage(error: unknown) {
	if (error instanceof McpToolError || isClientDomainError(error))
		return error.message;
	if (isAiError(error)) {
		switch (error.code) {
			case AI_ERROR_CODES.AI_DISABLED:
			case AI_ERROR_CODES.AI_NOT_CONFIGURED:
			case AI_ERROR_CODES.AI_DIMENSION_MISMATCH:
			case AI_ERROR_CODES.BAD_REQUEST:
				return error.message;
			default:
				return "模型调用失败，检查向量化模型配置或稍后重试";
		}
	}
	return "工具执行失败，请稍后重试";
}

// SDK 默认会把回调抛出的异常原文发给客户端。存储、数据库和模型的内部诊断只留在服务端。
export async function toolResult(
	execute: () => Promise<Record<string, unknown>>,
) {
	try {
		const data = await execute();
		return {
			structuredContent: data,
			content: [{ type: "text" as const, text: JSON.stringify(data) }],
		};
	} catch (error) {
		return {
			isError: true,
			content: [{ type: "text" as const, text: publicMessage(error) }],
		};
	}
}
