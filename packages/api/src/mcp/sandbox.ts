import type { Database, DriveNodeRow } from "@cloudstorage/db";
import { validateNodeName } from "../lib/names";
import { findActiveChildByName, getNodeById } from "../lib/nodes";

// 同一次路径解析基于同一份快照，避免并发移动时拼接出从未存在过的父子链。
const snapshot = {
	isolationLevel: "repeatable read",
	accessMode: "read only",
} as const;

function inaccessible(): never {
	throw new Error("节点不存在或不在 MCP 授权范围内");
}

export function createSandbox(db: Database, rootId: string | null) {
	async function active(tx: Pick<Database, "select">, id: string) {
		const node = await getNodeById(tx, id);
		if (!node || node.deletedAt) inaccessible();
		return node;
	}
	return {
		rootId,
		// 空路径表示授权起点。工具参数是展示名，不做 URL 解码和文件系统路径归一化。
		async resolvePath(path: string) {
			const segments =
				path === ""
					? []
					: path.split("/").map((part) => validateNodeName(part).name);
			return db.transaction(async (tx) => {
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
			}, snapshot);
		},
		async resolveId(id: string) {
			return db.transaction(async (tx) => {
				const node = await active(tx, id);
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
					cursor = await active(tx, cursor.parentId);
					if (cursor.type !== "folder") inaccessible();
				}
				if (cursor.id === rootId && cursor.type !== "folder") inaccessible();
				return { node, path: names.reverse().join("/") };
			}, snapshot);
		},
	};
}
