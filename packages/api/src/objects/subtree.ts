import {
	type Database,
	type DriveNodeRow,
	driveNodes,
	eq,
} from "@cloudstorage/db";

export type SubtreeEntry = { id: string; path: string };

export type SubtreeNodeIdsOptions = { includeDeleted?: boolean };

export type SubtreeRoot = {
	id: string;
	/** 根显示名；省略时使用节点自身名称。 */
	name?: string;
};

export type SubtreeWalkEntry = {
	node: DriveNodeRow;
	path: string;
	isRoot: boolean;
	/** 条目所属根在传入 roots 中的下标；重复根时用于区分根级选项。 */
	rootIndex: number;
};

export type SubtreeWalkSkip = {
	id: string;
	path: string;
	reason: "node_missing" | "deleted";
};

export type SubtreeWalkOptions = {
	includeDeleted?: boolean;
	/**
	 * 默认 true：跨根去重，根与后代都不重复返回（01 既有语义）。
	 * false：每个根独立走查，重复根与重复条目按出现次数保留（packZip 保持旧打包行为）。
	 */
	dedupeAcrossRoots?: boolean;
	/** 活跃遍历遇到缺失根、已删除根或已删除子节点时回调；已删除子节点不下钻。 */
	onSkip?: (entry: SubtreeWalkSkip) => void | Promise<void>;
};

type Executor = Pick<Database, "select">;

const MAX_DEPTH = 1000;

/**
 * 旧数据面/归档打包对单个子树收集设过 20_000 条目的保护上限；路径形态沿用该上限，
 * 节点标识形态不设上限（删除、恢复与彻底清理必须覆盖完整子树）。
 */
const MAX_PATH_ENTRIES = 20_000;

/**
 * 唯一的子树遍历实现：从根节点按父链递归下钻，读取全部直接子节点。
 * - 默认只收活跃节点：已删除根/子节点不进入结果，遇到已删除子节点不下钻；命中时回调 onSkip。
 * - includeDeleted: true 时返回完整子树（含已删除根/子节点并继续下钻），供回收站恢复与彻底清理使用。
 * - 默认跨根去重；dedupeAcrossRoots: false 时按根独立走查，保留重复根与重复条目。
 * 根文件路径即根显示名；根文件夹只产生后代条目 `<rootName>/...`；根不存在时静默跳过并回调。
 */
export async function walkSubtreeEntries(
	executor: Executor,
	roots: (string | SubtreeRoot)[],
	options: SubtreeWalkOptions = {},
): Promise<SubtreeWalkEntry[]> {
	const includeDeleted = options.includeDeleted ?? false;
	const dedupeAcrossRoots = options.dedupeAcrossRoots ?? true;
	const onSkip = options.onSkip;
	const entries: SubtreeWalkEntry[] = [];
	let seen = new Set<string>();

	async function walkChildren(
		parent: DriveNodeRow,
		parentPath: string,
		depth: number,
		rootIndex: number,
	): Promise<void> {
		if (depth > MAX_DEPTH) return;
		const children = await executor
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.parentId, parent.id));
		for (const child of children) {
			if (seen.has(child.id)) continue;
			const path = `${parentPath}/${child.name}`;
			if (!includeDeleted && child.deletedAt) {
				// 已删除子节点既不进入结果也不下钻；回调跳过以便打包方报告。
				await onSkip?.({ id: child.id, path, reason: "deleted" });
				continue;
			}
			seen.add(child.id);
			entries.push({ node: child, path, isRoot: false, rootIndex });
			if (child.type === "folder") {
				await walkChildren(child, path, depth + 1, rootIndex);
			}
		}
	}

	for (const [rootIndex, rawRoot] of roots.entries()) {
		const root: SubtreeRoot =
			typeof rawRoot === "string" ? { id: rawRoot } : rawRoot;
		if (dedupeAcrossRoots && seen.has(root.id)) continue;
		if (!dedupeAcrossRoots) seen = new Set<string>();
		const rows = await executor
			.select()
			.from(driveNodes)
			.where(eq(driveNodes.id, root.id))
			.limit(1);
		const node = rows[0];
		if (!node) {
			await onSkip?.({
				id: root.id,
				path: root.name ?? root.id,
				reason: "node_missing",
			});
			continue;
		}
		if (!includeDeleted && node.deletedAt) {
			await onSkip?.({
				id: node.id,
				path: root.name ?? node.name ?? node.id,
				reason: "deleted",
			});
			continue;
		}
		seen.add(node.id);
		const path = root.name ?? node.name;
		entries.push({ node, path, isRoot: true, rootIndex });
		if (node.type === "folder") {
			await walkChildren(node, path, 0, rootIndex);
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
	const entries = await walkSubtreeEntries(executor, rootIds);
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
	const entries = await walkSubtreeEntries(executor, rootIds, {
		includeDeleted: options?.includeDeleted ?? false,
	});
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
