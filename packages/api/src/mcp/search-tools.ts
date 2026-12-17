import { z } from "zod";
import { createAiModule } from "../ai";
import type { McpToolRegistrar } from "./handler";
import { targetFields } from "./sandbox";
import { toolResult } from "./tool-result";

export const registerSearchTools: McpToolRegistrar = (
	server,
	{ context, sandbox, signal },
) => {
	server.registerTool(
		"semantic_search",
		{
			description:
				"在授权范围内检索相关文档段落，返回相对路径、摘录、定位信息和得分。",
			inputSchema: z.strictObject({
				...targetFields,
				query: z.string().trim().min(1).max(4000),
			}),
			annotations: { readOnlyHint: true },
		},
		({ query, path, nodeId }) =>
			toolResult(async () => {
				const { node } = await sandbox.resolveOrRoot({ path, nodeId });
				const ai = createAiModule({
					db: context.db,
					encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
					fetch: context.aiFetch,
				});
				const result = await ai.retrieve({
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
				});
				const hits = await Promise.all(
					result.hits.map(
						async ({ nodeId, locator: { excerpt, ...locator }, score }) => {
							const { path } = await sandbox.resolveId(nodeId);
							return { path, excerpt, locator, score };
						},
					),
				);
				return { hits };
			}),
	);
};
