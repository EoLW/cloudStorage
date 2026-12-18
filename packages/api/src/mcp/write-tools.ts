import type { DriveNodeRow } from "@cloudstorage/db";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createScopedFileSpace } from "../file-space";
import { insertAudit } from "../lib/audit";
import { assertUploadAllowed, getDefaultConnection } from "../lib/nodes";
import type { McpToolContext, McpToolRegistrar } from "./handler";
import { type Target, targetFields } from "./sandbox";
import { McpToolError, toolResult } from "./tool-result";

function result(node: DriveNodeRow | undefined, parentPath: string) {
	if (!node) throw new McpToolError("节点不存在");
	return {
		id: node.id,
		name: node.name,
		type: node.type,
		path: parentPath ? `${parentPath}/${node.name}` : node.name,
		size: node.size,
	};
}

function createWriteContext(
	{ context, credential, sandbox }: McpToolContext,
	tool: string,
) {
	const actor = { actorId: context.user.id, actorName: context.user.name };
	const space = createScopedFileSpace(context, {
		rootId: sandbox.rootId,
		onMutation: (tx, nodeId) =>
			insertAudit(tx, context, {
				action: `mcp.${tool}`,
				resourceType: "node",
				resourceId: nodeId,
				metadata: { source: "mcp", credentialId: credential.id },
			}),
	});
	return { actor, space, sandbox, db: context.db };
}

type WriteContext = ReturnType<typeof createWriteContext>;

function defineWriteTool<Fields extends z.ZodRawShape>(
	description: string,
	fields: Fields,
	execute: (
		input: z.infer<z.ZodObject<Fields>>,
		context: WriteContext,
	) => Promise<ReturnType<typeof result>>,
) {
	const inputSchema = z.strictObject(fields);
	return (server: McpServer, name: string, tools: McpToolContext) => {
		server.registerTool<never, typeof inputSchema>(
			name,
			{ description, inputSchema },
			(args) =>
				toolResult(async () => {
					tools.signal.throwIfAborted();
					return execute(args, createWriteContext(tools, name));
				}),
		);
	};
}

async function resolveWriteSource(
	sandbox: WriteContext["sandbox"],
	target: Target,
) {
	const entry = await sandbox.resolve(target);
	if (!entry.node || entry.node.id === sandbox.rootId)
		throw new McpToolError("不能操作沙箱根目录本身");
	return {
		node: entry.node,
		parentPath: entry.path.split("/").slice(0, -1).join("/"),
	};
}

const transferFields = {
	...targetFields,
	targetParentPath: z
		.string()
		.optional()
		.describe(
			"目标文件夹相对路径，空字符串表示授权起点，与 targetParentId 二选一",
		),
	targetParentId: z
		.string()
		.min(1)
		.optional()
		.describe("目标文件夹标识，与 targetParentPath 二选一"),
};

async function resolveTransfer(
	args: z.infer<z.ZodObject<typeof transferFields>>,
	{ actor, sandbox }: WriteContext,
) {
	const { node } = await resolveWriteSource(sandbox, args);
	const target = await sandbox.resolve({
		path: args.targetParentPath,
		nodeId: args.targetParentId,
	});
	return {
		input: {
			nodeIds: [node.id],
			targetParentId: target.node?.id ?? null,
			...actor,
		},
		parentPath: target.path,
	};
}

const writeTools = {
	create_folder: defineWriteTool(
		"按相对路径新建文件夹，父目录必须存在",
		{ path: z.string() },
		async ({ path }, { sandbox, space, actor }) => {
			const { parentId, parentPath, name } = await sandbox.destination(path);
			return result(
				await space.createFolder({ parentId, name, ...actor }),
				parentPath,
			);
		},
	),
	write_text_file: defineWriteTool(
		"按相对路径写入不超过 1 MB 的 UTF-8 文本，同名默认拒绝，overwrite 将旧节点移入回收站，keepBoth 保留两份",
		{
			path: z.string(),
			content: z.string(),
			conflict: z.enum(["fail", "overwrite", "keepBoth"]).default("fail"),
		},
		async ({ path, content, conflict }, { db, sandbox, space, actor }) => {
			const size = Buffer.byteLength(content, "utf8");
			if (size > 1024 * 1024) throw new McpToolError("UTF-8 文本不能超过 1 MB");
			const { parentId, parentPath, name } = await sandbox.destination(path);
			const connection = await getDefaultConnection(db);
			if (!connection) throw new McpToolError("尚未配置默认存储连接");
			await assertUploadAllowed(db, { connectionId: connection.id, size });
			const file = await space.commitFile({
				parentId,
				name,
				conflict,
				...actor,
				source: {
					kind: "bytes",
					content: Buffer.from(content, "utf8"),
					connectionId: connection.id,
				},
			});
			if (file.skipped) throw new McpToolError("未写入文件");
			return result(file.node, parentPath);
		},
	),
	rename_node: defineWriteTool(
		"重命名文件或文件夹，不改变所在目录",
		{ ...targetFields, newName: z.string() },
		async (args, { sandbox, space, actor }) => {
			const { node, parentPath } = await resolveWriteSource(sandbox, args);
			const renamed = await space.rename({
				nodeId: node.id,
				name: args.newName,
				...actor,
			});
			return result(renamed.node, parentPath);
		},
	),
	move_node: defineWriteTool(
		"移动到目标文件夹",
		transferFields,
		async (args, context) => {
			const { input, parentPath } = await resolveTransfer(args, context);
			return result((await context.space.move(input)).moved[0], parentPath);
		},
	),
	copy_node: defineWriteTool(
		"复制到目标文件夹，同名时保留两份",
		transferFields,
		async (args, context) => {
			const { input, parentPath } = await resolveTransfer(args, context);
			return result((await context.space.copy(input)).copied[0], parentPath);
		},
	),
	delete_node: defineWriteTool(
		"将文件或文件夹移入回收站",
		targetFields,
		async (args, { sandbox, space, actor }) => {
			const { node, parentPath } = await resolveWriteSource(sandbox, args);
			const { trashed } = await space.moveToTrash({
				nodeIds: [node.id],
				...actor,
			});
			return result(trashed[0]?.node, parentPath);
		},
	),
};

export const registerWriteTools: McpToolRegistrar = (server, tools) => {
	if (tools.credential.permission !== "readWrite") return;
	for (const [name, register] of Object.entries(writeTools)) {
		register(server, name, tools);
	}
};

// SDK 对未注册的工具只返回“工具不存在”。在 SDK 已解析的每条请求上给出明确权限错误，
// 不重新读取 HTTP 请求体，也不替换浏览或检索工具的分派。
export function registerReadOnlyGuard(transport: Transport) {
	const dispatch = transport.onmessage;
	transport.onmessage = (message, extra) => {
		if (
			isJSONRPCRequest(message) &&
			message.method === "tools/call" &&
			typeof message.params?.name === "string" &&
			Object.hasOwn(writeTools, message.params.name)
		) {
			void transport
				.send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						isError: true,
						content: [{ type: "text", text: "MCP 凭据为只读，没有写入权限" }],
					},
				})
				.catch((error: Error) => transport.onerror?.(error));
			return;
		}
		dispatch?.(message, extra);
	};
}
