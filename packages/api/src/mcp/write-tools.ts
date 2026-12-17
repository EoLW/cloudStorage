import { type Database, type DriveNodeRow, sql } from "@cloudstorage/db";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { createFileSpace } from "../file-space";
import { writeAudit } from "../lib/audit";
import { validateNodeName } from "../lib/names";
import { assertUploadAllowed, getDefaultConnection } from "../lib/nodes";
import type { McpToolRegistrar } from "./handler";

const readOnlyMessage = "MCP 凭据为只读，没有写入权限";
const writeTools = new Set([
	"write_text_file",
	"create_folder",
	"rename_node",
	"move_node",
	"copy_node",
	"delete_node",
]);

// SDK 对未注册的工具只返回“工具不存在”。在 SDK 已解析的每条请求上给出明确权限错误，
// 不重新读取 HTTP 请求体，也不替换浏览或检索工具的分派。
function registerReadOnlyGuard(transport: Transport) {
	const dispatch = transport.onmessage;
	transport.onmessage = (message, extra) => {
		if (
			isJSONRPCRequest(message) &&
			message.method === "tools/call" &&
			typeof message.params?.name === "string" &&
			writeTools.has(message.params.name)
		) {
			void transport
				.send({
					jsonrpc: "2.0",
					id: message.id,
					result: {
						isError: true,
						content: [{ type: "text", text: readOnlyMessage }],
					},
				})
				.catch((error: Error) => transport.onerror?.(error));
			return;
		}
		dispatch?.(message, extra);
	};
}

// 在数据库中累计活跃子树，避免把大目录的所有标识传回应用再拼成 IN 参数。
// FileSpace 为每个文件复制一份对象，多个存储连接上的放置只计一次。
async function copySize(db: Database, nodeId: string) {
	const { rows } = await db.execute<{ total: string }>(sql`
		WITH RECURSIVE subtree(id) AS (
			SELECT id FROM drive_nodes WHERE id = ${nodeId} AND deleted_at IS NULL
			UNION
			SELECT child.id FROM drive_nodes child
			JOIN subtree ON child.parent_id = subtree.id
			WHERE child.deleted_at IS NULL
		)
		SELECT coalesce(sum(bytes), 0) AS total FROM (
			SELECT max(p.size) AS bytes FROM object_placements p
			JOIN subtree ON p.node_id = subtree.id
			WHERE p.status = 'active'
			GROUP BY p.node_id
		) files
	`);
	return Number(rows[0]?.total);
}

function result(node: DriveNodeRow | undefined, parentPath: string) {
	if (!node) throw new Error("节点不存在");
	return {
		id: node.id,
		name: node.name,
		type: node.type,
		path: parentPath ? `${parentPath}/${node.name}` : node.name,
		size: node.size,
	};
}

export const registerWriteTools: McpToolRegistrar = (
	server,
	{ context, credential, sandbox, signal },
) => {
	if (credential.permission !== "readWrite") {
		// 每个请求独占一个服务实例。等 SDK 安装分派器后再拦截，其他工具仍由原分派器执行。
		const connect = server.connect.bind(server);
		server.connect = async (transport) => {
			await connect(transport);
			registerReadOnlyGuard(transport);
		};
		return;
	}
	const space = createFileSpace(context);
	const actor = { actorId: context.user.id, actorName: context.user.name };

	async function write(
		tool: string,
		execute: () => Promise<ReturnType<typeof result>>,
	) {
		if (credential.permission !== "readWrite") throw new Error(readOnlyMessage);
		signal.throwIfAborted();
		const node = await execute();
		await writeAudit(context, {
			action: `mcp.${tool}`,
			resourceType: "node",
			resourceId: node.id,
			metadata: { source: "mcp", credentialId: credential.id },
		});
		return {
			content: [{ type: "text" as const, text: JSON.stringify(node) }],
			structuredContent: node,
		};
	}

	async function destination(path: string) {
		const parts = path.split("/");
		const { name } = validateNodeName(parts.pop() ?? "");
		if (parts[0] === "") throw new Error("请提供相对于沙箱根目录的路径");
		const parent = await sandbox.resolvePath(parts.join("/"));
		return { parentId: parent.node?.id ?? null, parentPath: parent.path, name };
	}

	server.registerTool(
		"create_folder",
		{
			description: "按相对路径新建文件夹，父目录必须存在",
			inputSchema: z.strictObject({ path: z.string() }),
		},
		({ path }) =>
			write("create_folder", async () => {
				const { parentId, parentPath, name } = await destination(path);
				return result(
					await space.createFolder({ parentId, name, ...actor }),
					parentPath,
				);
			}),
	);

	async function checkQuota(size: number) {
		const connection = await getDefaultConnection(context.db);
		if (!connection) throw new Error("尚未配置默认存储连接");
		await assertUploadAllowed(context.db, {
			connectionId: connection.id,
			size,
		});
		return connection.id;
	}

	server.registerTool(
		"write_text_file",
		{
			description:
				"按相对路径写入不超过 1 MB 的 UTF-8 文本，同名默认拒绝，overwrite 将旧节点移入回收站，keepBoth 保留两份",
			inputSchema: z.strictObject({
				path: z.string(),
				content: z.string(),
				conflict: z.enum(["fail", "overwrite", "keepBoth"]).default("fail"),
			}),
		},
		({ path, content, conflict }) =>
			write("write_text_file", async () => {
				const size = Buffer.byteLength(content, "utf8");
				if (size > 1024 * 1024) throw new Error("UTF-8 文本不能超过 1 MB");
				const { parentId, parentPath, name } = await destination(path);
				const connectionId = await checkQuota(size);
				const file = await space.commitFile({
					parentId,
					name,
					conflict,
					...actor,
					source: {
						kind: "bytes",
						content: Buffer.from(content, "utf8"),
						connectionId,
					},
				});
				if (file.skipped) throw new Error("未写入文件");
				return result(file.node, parentPath);
			}),
	);

	const sourceFields = {
		path: z.string().optional().describe("节点相对路径，与 nodeId 二选一"),
		nodeId: z.string().min(1).optional().describe("节点标识，与 path 二选一"),
	};
	const transferSchema = z.strictObject({
		...sourceFields,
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
	});

	async function resolve(path: string | undefined, id: string | undefined) {
		if (path !== undefined && id === undefined)
			return sandbox.resolvePath(path);
		if (path === undefined && id !== undefined) return sandbox.resolveId(id);
		throw new Error("路径和节点标识必须且只能提供一个");
	}

	async function source({ path, nodeId }: z.infer<typeof transferSchema>) {
		const entry = await resolve(path, nodeId);
		if (!entry.node || entry.node.id === sandbox.rootId)
			throw new Error("不能操作沙箱根目录本身");
		return {
			node: entry.node,
			parentPath: entry.path.split("/").slice(0, -1).join("/"),
		};
	}

	server.registerTool(
		"rename_node",
		{
			description: "重命名文件或文件夹，不改变所在目录",
			inputSchema: z.strictObject({ ...sourceFields, newName: z.string() }),
		},
		(args) =>
			write("rename_node", async () => {
				const { node, parentPath } = await source(args);
				const renamed = await space.rename({
					nodeId: node.id,
					name: args.newName,
					...actor,
				});
				return result(renamed.node, parentPath);
			}),
	);

	for (const tool of ["move_node", "copy_node"] as const) {
		server.registerTool(
			tool,
			{
				description:
					tool === "move_node"
						? "移动到目标文件夹"
						: "复制到目标文件夹，同名时保留两份",
				inputSchema: transferSchema,
			},
			(args) =>
				write(tool, async () => {
					const { node } = await source(args);
					const target = await resolve(
						args.targetParentPath,
						args.targetParentId,
					);
					const input = {
						nodeIds: [node.id],
						targetParentId: target.node?.id ?? null,
						...actor,
					};
					if (tool === "move_node")
						return result((await space.move(input)).moved[0], target.path);
					await checkQuota(await copySize(context.db, node.id));
					return result((await space.copy(input)).copied[0], target.path);
				}),
		);
	}

	server.registerTool(
		"delete_node",
		{
			description: "将文件或文件夹移入回收站",
			inputSchema: z.strictObject(sourceFields),
		},
		(args) =>
			write("delete_node", async () => {
				const { node, parentPath } = await source(args);
				const { trashed } = await space.moveToTrash({
					nodeIds: [node.id],
					...actor,
				});
				return result(trashed[0]?.node, parentPath);
			}),
	);
};
