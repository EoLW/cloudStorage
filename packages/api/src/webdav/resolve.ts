import type { Context as ApiContext } from "@cloudstorage/api/context";
import { findActiveChildByName } from "@cloudstorage/api/lib/nodes";
import type { DriveNodeRow } from "@cloudstorage/db";

export type WebdavPathContext = Pick<ApiContext, "db">;

export type ResolvedWebdavPath = {
	node: DriveNodeRow | null;
	/** 解析失败时为已匹配的最后一级节点；解析成功时恒为 null。 */
	parent: DriveNodeRow | null;
};

export type ResolvedWebdavParent = {
	parent: DriveNodeRow | null;
	name: string | null;
	existing: DriveNodeRow | null;
};

/**
 * 逐段按「父节点 + 规范化名」查活跃子节点（与文件空间共用 findActiveChildByName）。
 * 大小写与 Unicode 等价写法命中同一节点；不再拉取整层子节点。
 */
export async function resolvePath(
	context: WebdavPathContext,
	segments: string[],
): Promise<ResolvedWebdavPath> {
	let parent: DriveNodeRow | null = null;
	let currentId: string | null = null;
	for (const segment of segments) {
		const found = await findActiveChildByName(context.db, currentId, segment);
		if (!found) return { node: null, parent };
		parent = found;
		currentId = found.id;
	}
	return { node: parent, parent: null };
}

/**
 * 解析目标路径的父节点、末段名称与已存在的目标节点。
 * 只解析父段一次，末段直接按名查已有节点，不重复解析整条路径。
 */
export async function parentForSegments(
	context: WebdavPathContext,
	segments: string[],
): Promise<ResolvedWebdavParent> {
	if (!segments.length) return { parent: null, name: null, existing: null };
	const name = segments[segments.length - 1] ?? "";
	const parentSegments = segments.slice(0, -1);
	const { node: parent } = await resolvePath(context, parentSegments);
	if (parentSegments.length > 0 && !parent) {
		return { parent: null, name, existing: null };
	}
	const existing = await findActiveChildByName(
		context.db,
		parent?.id ?? null,
		name,
	);
	return { parent, name, existing };
}
