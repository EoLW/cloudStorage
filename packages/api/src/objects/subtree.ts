import {
	and,
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
	isNull,
} from "@cloudstorage/db";

export type SubtreeEntry = { id: string; path: string };

export type SubtreeNodeIdsOptions = { includeDeleted?: boolean };

type Executor = Pick<Database, "select">;

type WalkEntry = { node: DriveNodeRow; path: string };

const MAX_DEPTH = 1000;

/**
 * 旧数据面/归档打包对单个子树收集设过 20_000 条目的保护上限；路径形态沿用该上限，
 * 节点标识形态不设上限（删除、恢复与彻底清理必须覆盖完整子树）。
 */
const MAX_PATH_ENTRIES = 20_000;

/**
 * 唯一的子树遍历实现：从根节点按父链递归下钻。
 * - 默认只收活跃节点：已删除根不进入结果；已删除子节点既不进入结果也不继续下钻。
 * - includeDeleted: true 时返回完整子树（含已删除节点并继续下钻），供回收站恢复与彻底清理使用。
 * 同一节点只返回一次，根不存在时跳过该根。
 */
async function walkSubtree(
	executor: Executor,
	rootIds: string[],
	includeDeleted: boolean,
): Promise<WalkEntry[]> {
	const entries: WalkEntry[] = [];
	const seen = new Set<string>();

	async function walkChildren(
		parent: DriveNodeRow,
		parentPath: string,
		depth: number,
	): Promise<void> {
		if (depth > MAX_DEPTH) return;
		const condition = includeDeleted
			? eq(driveNodes.parentId, parent.id)
			: and(eq(driveNodes.parentId, parent.id), isNull(driveNodes.deletedAt));
		const children = await executor.select().from(driveNodes).where(condition);
		for (const child of children) {
			if (seen.has(child.id)) continue;
			if (!includeDeleted && child.deletedAt) continue;
			seen.add(child.id);
			const path = `${parentPath}/${child.name}`;
			entries.push({ node: child, path });
			if (child.type === "folder") {
				await walkChildren(child, path, depth + 1);
			}
		}
	}

	for (const rootId of rootIds) {
		if (seen.has(rootId)) continue;
		const rows = await executor
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, rootId))
			.limit(1);
		const node = rows[0];
		if (!node) continue;
		if (!includeDeleted && node.deletedAt) continue;
		seen.add(node.id);
		entries.push({ node, path: node.name });
		if (node.type === "folder") {
			await walkChildren(node, node.name, 0);
		}
	}

	return entries;
}

/**
 * 带路径条目形态：根文件 → `name`；根文件夹 → 后代文件 `<rootName>/...`，
 * 根文件夹自身不产生条目；已删除节点不进入结果。
 */
export async function collectPathEntries(
	executor: Executor,
	rootIds: string[],
): Promise<SubtreeEntry[]> {
	if (!rootIds.length) return [];
	const entries = await walkSubtree(executor, rootIds, false);
	return entries
		.filter((entry) => entry.node.type === "file")
		.slice(0, MAX_PATH_ENTRIES)
		.map((entry) => ({ id: entry.node.id, path: entry.path }));
}

/** 仅节点标识形态：默认活跃节点；includeDeleted 时返回完整子树（含已删除节点）。 */
export async function collectNodeIds(
	executor: Executor,
	rootIds: string[],
	options?: SubtreeNodeIdsOptions,
): Promise<string[]> {
	if (!rootIds.length) return [];
	const entries = await walkSubtree(
		executor,
		rootIds,
		options?.includeDeleted ?? false,
	);
	return entries.map((entry) => entry.node.id);
}

/**
 * 供文件空间事务内使用（保留 tx/executor 参数）：与模块遍历同一份规则。
 * softDelete 等活跃遍历不传 includeDeleted；回收站恢复与彻底清理传 includeDeleted: true。
 */
export async function collectSubtreeNodeIds(
	executor: Executor,
	rootIds: string[],
	options?: SubtreeNodeIdsOptions,
): Promise<string[]> {
	return collectNodeIds(executor, rootIds, options);
}
