import { normalizeNameKey } from "@cloudstorage/api/lib/names";

import type { LockStore } from "./ports";

/** 锁键沿用既有 Redis 前缀（模块内部实现细节，不对外导出）。 */
const LOCK_KEY_PREFIX = "webdav:lock:";

/** 锁冲突统一文案：常见写门、目标锁门与 LOCK 冲突共用（423）。 */
export const LOCKED_MESSAGE = "资源已被锁定";

/**
 * 锁键统一规范化：路径段与节点匹配同源（trim + NFC + 小写），
 * 大小写、首尾空白与 Unicode 等价写法映射到同一把锁。根路径为 "webdav:lock:"。
 */
export function lockKey(segments: string[]): string {
	return `${LOCK_KEY_PREFIX}${segments.map((segment) => normalizeNameKey(segment)).join("/")}`;
}

export type CheckLockResult =
	| { status: "unlocked" }
	| { status: "locked"; token: string }
	| { status: "unavailable" };

export type WriteLockGateResult =
	| { status: "ok" }
	| { status: "locked"; token: string }
	| { status: "unavailable"; cause: "store-missing" | "store-error" };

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

/**
 * 写方法公共锁门：把「锁存储不可用」的两种原因分开返回，供接入层维持既有文案与顺序：
 * - store-missing：锁端口缺失/未注入 → 调用方映射 500「Redis 不可用，无法安全执行 WebDAV 写操作」；
 * - store-error：锁端口读取异常 → 调用方映射 500「Redis 不可用，无法校验 WebDAV 锁」；
 * - locked：祖先链命中且令牌不匹配 → 调用方映射 423「资源已被锁定」。
 * 只读窗口 403 与业务校验失败由调用方按既有顺序处理。
 */
export async function checkWriteLock(
	lockStore: LockStore | null | undefined,
	segments: string[],
	provided: { ifHeader?: string; lockToken?: string } = {},
): Promise<WriteLockGateResult> {
	if (!lockStore) return { status: "unavailable", cause: "store-missing" };
	const result = await checkLock(lockStore, segments, provided);
	if (result.status === "unavailable") {
		return { status: "unavailable", cause: "store-error" };
	}
	if (result.status === "locked") {
		return { status: "locked", token: result.token };
	}
	return { status: "ok" };
}
