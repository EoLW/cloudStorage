import { normalizeNameKey } from "@cloudstorage/api/lib/names";

import type { LockStore } from "./ports";

/** 锁键沿用既有 Redis 前缀。 */
export const LOCK_KEY_PREFIX = "webdav:lock:";

/**
 * 锁键统一规范化：路径段与节点匹配同源（NFC + 小写），
 * 大小写与 Unicode 等价写法映射到同一把锁。根路径为 "webdav:lock:"。
 */
export function lockKey(segments: string[]): string {
	return `${LOCK_KEY_PREFIX}${segments.map((segment) => normalizeNameKey(segment)).join("/")}`;
}

export type CheckLockResult =
	| { status: "unlocked" }
	| { status: "locked"; token: string }
	| { status: "unavailable" };

/**
 * 沿祖先链（自身到根）检查锁，与既有行为一致：
 * - 锁只沿祖先链生效：根锁影响所有路径，目录锁影响其后代；不检查后代锁；
 * - provided 里的 If 与 Lock-Token 原始值按子串匹配完整 token 或裸 UUID；
 * - 锁存储缺失或读取异常返回 unavailable，由调用方映射为 500，绝不静默放行。
 */
export async function checkLock(
	lockStore: LockStore | null,
	segments: string[],
	provided: { ifHeader?: string; lockToken?: string } = {},
): Promise<CheckLockResult> {
	if (!lockStore) return { status: "unavailable" };
	const tokenText = `${provided.ifHeader ?? ""} ${provided.lockToken ?? ""}`;
	try {
		for (let depth = segments.length; depth >= 0; depth -= 1) {
			const token = await lockStore.get(lockKey(segments.slice(0, depth)));
			if (!token) continue;
			if (
				tokenText.includes(token) ||
				tokenText.includes(token.replace("opaquelocktoken:", ""))
			) {
				continue;
			}
			return { status: "locked", token };
		}
		return { status: "unlocked" };
	} catch {
		return { status: "unavailable" };
	}
}
