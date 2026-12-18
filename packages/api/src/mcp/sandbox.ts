import {
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
} from "@cloudstorage/db";
import { z } from "zod";
import { validateNodeName } from "../lib/names";
import { findActiveChildByName, getNodeById } from "../lib/nodes";
import { McpToolError } from "./tool-result";

export const targetFields = {
	path: z
		.string()
		.optional()
		.describe("沙箱相对路径，空字符串表示授权起点，与 nodeId 二选一"),
	nodeId: z.string().min(1).optional().describe("节点标识，与 path 二选一"),
};

type Reader = Pick<Database, "select">;
export type Target = { path?: string; nodeId?: string };

// 同一次路径解析基于同一份快照，避免并发移动时拼接出从未存在过的父子链。
const snapshot = {
	isolationLevel: "repeatable read",
	accessMode: "read only",
} as const;

function inaccessible(): never {
	throw new McpToolError("节点不存在或不在 MCP 授权范围内");
}

export function createSandbox(db: Database, rootId: string | null) {
	async function active(tx: Reader, id: string, lock = false) {
		const node = lock
			? (
					await tx
						.select()
						.from(driveNodes)
						.where(eq(driveNodes.id, id))
						.for("share")
				)[0]
			: await getNodeById(tx, id);
		if (!node || node.deletedAt) inaccessible();
		return node;
	}
	// 空路径表示授权起点。工具参数是展示名，不做 URL 解码和文件系统路径归一化。
	async function byPath(tx: Reader, path: string) {
		const segments =
			path === ""
				? []
				: path.split("/").map((part) => validateNodeName(part).name);

		let node: DriveNodeRow | null =
			rootId === null ? null : await active(tx, rootId);
		if (node && node.type !== "folder") inaccessible();
		const names: string[] = [];
		for (const segment of segments) {
			if (node && node.type !== "folder") inaccessible();
			node = await findActiveChildByName(tx, node?.id ?? null, segment);
			if (!node) inaccessible();
			names.push(node.name);
		}
		return { node, path: names.join("/") };
	}
	async function byId(tx: Reader, id: string, lock = false) {
		const node = await active(tx, id, lock);
		let cursor = node;
		const names: string[] = [];
		const seen = new Set<string>();
		while (cursor.id !== rootId) {
			if (seen.has(cursor.id)) inaccessible();
			seen.add(cursor.id);
			names.push(cursor.name);
			if (cursor.parentId === null) {
				if (rootId !== null) inaccessible();
				break;
			}
			cursor = await active(tx, cursor.parentId, lock);
			if (cursor.type !== "folder") inaccessible();
		}
		if (cursor.id === rootId && cursor.type !== "folder") inaccessible();
		return { node, path: names.reverse().join("/") };
	}

	function resolveId(id: string) {
		return db.transaction((tx) => byId(tx, id), snapshot);
	}
	function resolveIn(tx: Reader, { path, nodeId }: Target) {
		if (path !== undefined && nodeId === undefined) return byPath(tx, path);
		if (path === undefined && nodeId !== undefined) return byId(tx, nodeId);
		throw new McpToolError("路径和节点标识必须且只能提供一个");
	}
	function resolve(target: Target) {
		return db.transaction((tx) => resolveIn(tx, target), snapshot);
	}
	function read<T>(
		target: Target,
		query: (
			tx: Reader,
			entry: Awaited<ReturnType<typeof byPath>>,
		) => Promise<T>,
	) {
		return db.transaction(async (tx) => {
			const entry =
				target.path === undefined && target.nodeId === undefined
					? await byPath(tx, "")
					: await resolveIn(tx, target);
			return query(tx, entry);
		}, snapshot);
	}
	function resolveOrRoot(target: Target) {
		return read(target, async (_, entry) => entry);
	}
	async function lockNode(tx: Reader, id: string) {
		await byId(tx, id, true);
	}
	async function destination(path: string) {
		const parts = path.split("/");
		const { name } = validateNodeName(parts.pop() ?? "");
		if (parts[0] === "") throw new McpToolError("请提供相对于沙箱根目录的路径");
		const parent = await resolve({ path: parts.join("/") });
		if (parent.node && parent.node.type !== "folder")
			throw new McpToolError("目标不是文件夹");
		return { parentId: parent.node?.id ?? null, parentPath: parent.path, name };
	}
	return {
		rootId,
		resolveId,
		resolve,
		resolveOrRoot,
		destination,
		read,
		lockNode,
	};
}
