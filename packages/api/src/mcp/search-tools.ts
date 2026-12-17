import { z } from "zod";
import { AI_ERROR_CODES, createAiModule, isAiError } from "../ai";
import type { McpToolRegistrar } from "./handler";

function searchError(error: unknown): never {
	// 上游响应和数据库错误可能含有内部地址或查询参数，只转发本地配置提示。
	if (isAiError(error)) {
		switch (error.code) {
			case AI_ERROR_CODES.AI_DISABLED:
			case AI_ERROR_CODES.AI_NOT_CONFIGURED:
			case AI_ERROR_CODES.AI_DIMENSION_MISMATCH:
				throw error;
		}
	}
	throw new Error("语义检索失败，请检查向量化模型配置或稍后重试");
}

export const registerSearchTools: McpToolRegistrar = (
	server,
	{ context, sandbox, signal },
) => {
	server.registerTool(
		"semantic_search",
		{
			description:
				"在授权范围内检索相关文档段落，返回相对路径、摘录、定位信息和得分。",
			inputSchema: z
				.strictObject({
					query: z.string().trim().min(1).max(4000),
					path: z
						.string()
						.optional()
						.describe("沙箱相对路径，留空检索整个授权范围"),
					nodeId: z
						.string()
						.min(1)
						.optional()
						.describe("文件夹或单文件标识，与 path 二选一"),
				})
				.refine(
					({ path, nodeId }) => path === undefined || nodeId === undefined,
					"路径和节点标识不能同时指定",
				),
			annotations: { readOnlyHint: true },
		},
		async ({ query, path, nodeId }) => {
			const { node } =
				nodeId === undefined
					? await sandbox.resolvePath(path ?? "")
					: await sandbox.resolveId(nodeId);
			const ai = createAiModule({
				db: context.db,
				encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
				fetch: context.aiFetch,
			});
			const result = await ai
				.retrieve({
					query,
					signal,
					withinFolderId:
						sandbox.rootId !== null && node?.id !== sandbox.rootId
							? sandbox.rootId
							: undefined,
					scope:
						node === null
							? { scopeType: "workspace" }
							: {
									scopeType: node.type === "file" ? "file" : "folder",
									scopeNodeId: node.id,
								},
				})
				.catch(searchError);
			const hits = await Promise.all(
				result.hits.map(
					async ({ nodeId, locator: { excerpt, ...locator }, score }) => {
						const { path } = await sandbox.resolveId(nodeId);
						return { path, excerpt, locator, score };
					},
				),
			);
			return {
				content: [{ type: "text", text: JSON.stringify({ hits }) }],
				structuredContent: { hits },
			};
		},
	);
};
