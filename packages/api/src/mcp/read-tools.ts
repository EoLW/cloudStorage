import {
	aiDocumentIndexes,
	asc,
	type DriveNodeRow,
	desc,
	driveNodes,
	eq,
	sql,
} from "@cloudstorage/db";
import { z } from "zod";
import { normalizeNameKey } from "../lib/names";
import type { McpToolContext, McpToolRegistrar } from "./handler";
import { readText } from "./read-text";

const target = z.strictObject({
	path: z
		.string()
		.optional()
		.describe("相对沙箱路径，空串表示根目录，与 nodeId 二选一"),
	nodeId: z.string().min(1).optional(),
});
const listing = target.extend({
	sort: z.enum(["name", "size", "createdAt", "updatedAt"]).default("name"),
	direction: z.enum(["asc", "desc"]).default("asc"),
	offset: z.int().nonnegative().default(0),
	limit: z.int().min(1).max(100).default(50),
});
async function resolveTarget(
	{ sandbox }: McpToolContext,
	{ nodeId, path }: z.infer<typeof target>,
) {
	if (nodeId === undefined) return sandbox.resolvePath(path ?? "");
	if (path !== undefined) throw new Error("请仅指定路径或节点标识之一");
	return sandbox.resolveId(nodeId);
}

function result(data: Record<string, unknown>) {
	return {
		structuredContent: data,
		content: [{ type: "text" as const, text: JSON.stringify(data) }],
	};
}

function metadata(node: DriveNodeRow, path: string, status: string | null) {
	const { id, name, type, size, mimeType, extension, createdAt, updatedAt } =
		node;
	return {
		id,
		path,
		name,
		type,
		size,
		mimeType,
		extension,
		createdAt,
		updatedAt,
		indexStatus: type === "file" ? (status ?? "unindexed") : null,
	};
}

async function list(
	tools: McpToolContext,
	input: z.infer<typeof listing>,
	query?: string,
) {
	const { node, path } = await resolveTarget(tools, input);
	if (node && node.type !== "folder") throw new Error("目标不是文件夹");
	const { offset, limit, sort, direction } = input;
	const order = direction === "asc" ? asc : desc;
	const parent = node
		? sql`n.parent_id = ${node.id}`
		: sql`n.parent_id is null`;
	const children = sql`
		SELECT n.id, n.name AS path, n.type FROM drive_nodes n
		WHERE ${parent} AND n.deleted_at IS NULL`;
	// 递归只沿活跃目录下钻，先限定子树再按展示名匹配和分页。
	const scope =
		query === undefined
			? children
			: sql`
				WITH RECURSIVE tree(id, path, type) AS (
					${children}
					UNION ALL
					SELECT n.id, tree.path || '/' || n.name, n.type FROM drive_nodes n
					JOIN tree ON n.parent_id = tree.id
					WHERE tree.type = 'folder' AND n.deleted_at IS NULL
				) SELECT id, path FROM tree`;
	const rows = await tools.context.db
		.select({
			node: driveNodes,
			status: aiDocumentIndexes.status,
			relative: sql<string>`visible.path`,
		})
		.from(driveNodes)
		.innerJoin(sql`(${scope}) visible`, sql`visible.id = ${driveNodes.id}`)
		.leftJoin(aiDocumentIndexes, eq(driveNodes.id, aiDocumentIndexes.nodeId))
		.where(
			query === undefined
				? undefined
				: sql`strpos(${driveNodes.nameNormalized}, ${normalizeNameKey(query)}) > 0`,
		)
		.orderBy(order(driveNodes[sort]), driveNodes.id)
		.limit(limit + 1)
		.offset(offset);
	if (node && (await tools.sandbox.resolveId(node.id)).path !== path)
		throw new Error("目录已移动，请重试");
	const items = rows
		.slice(0, limit)
		.map(({ node: child, status, relative }) =>
			metadata(child, path ? `${path}/${relative}` : relative, status),
		);
	return result({
		items,
		nextOffset: rows.length > limit ? offset + limit : null,
	});
}

export const registerReadTools: McpToolRegistrar = (server, tools) => {
	server.registerTool(
		"read_file_text",
		{
			description:
				"UTF-8 文本默认按 Unicode 字符，可按行读取。PDF 和 DOCX 按分块序号读取，每页最多 50 块。offset 从 0 开始，按 nextOffset 续读。",
			inputSchema: target.extend({
				unit: z.enum(["character", "line", "chunk"]).optional(),
				offset: z.int().nonnegative().default(0),
				limit: z.int().min(1).max(16384).optional(),
			}),
		},
		async (input) => {
			const { node, path } = await resolveTarget(tools, input);
			if (node?.type !== "file") throw new Error("请指定文件");
			return result({ path, ...(await readText(tools, node, input)) });
		},
	);
	server.registerTool(
		"list_directory",
		{ description: "分页浏览目录，按 nextOffset 续读。", inputSchema: listing },
		(input) => list(tools, input),
	);
	server.registerTool(
		"search_files",
		{
			description: "按展示名在授权目录及其子目录内搜索。",
			inputSchema: listing.extend({ query: z.string().trim().min(1).max(255) }),
		},
		(input) => list(tools, input, input.query),
	);
	server.registerTool(
		"get_file_info",
		{
			description: "查看文件或文件夹的元数据与文档索引状态。",
			inputSchema: target,
		},
		async (input) => {
			const { node, path } = await resolveTarget(tools, input);
			if (!node)
				return result({
					id: null,
					name: "",
					path,
					type: "folder",
					indexStatus: null,
				});
			const [index] = await tools.context.db
				.select({ status: aiDocumentIndexes.status })
				.from(aiDocumentIndexes)
				.where(eq(aiDocumentIndexes.nodeId, node.id));
			return result(metadata(node, path, index?.status ?? null));
		},
	);
};
