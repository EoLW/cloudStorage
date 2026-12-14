import type { LockStore } from "@cloudstorage/api/webdav";

type LockEntry = { token: string; expiresAt: number };

export type MemoryLockStore = LockStore & {
	/** 仅测试观察用：剩余 TTL（毫秒）；键不存在或已过期返回 null。 */
	remainingTtl(key: string): number | null;
	keys(): string[];
	clear(): void;
};

export type MemoryLockStoreOptions = {
	now?: () => number;
};

/**
 * LockStore 端口的内存实现：惰性过期、可注入时钟，语义与真实 Redis 实现一致。
 * 用于进程内协议测试与端口契约测试，不依赖真实 Redis。
 */
export function createMemoryLockStore(
	options: MemoryLockStoreOptions = {},
): MemoryLockStore {
	const now = options.now ?? (() => Date.now());
	const entries = new Map<string, LockEntry>();

	function liveEntry(key: string): LockEntry | null {
		const entry = entries.get(key);
		if (!entry) return null;
		if (entry.expiresAt <= now()) {
			entries.delete(key);
			return null;
		}
		return entry;
	}

	return {
		async get(key) {
			return liveEntry(key)?.token ?? null;
		},
		async setIfAbsent(key, token, ttlMs) {
			if (liveEntry(key)) return false;
			entries.set(key, { token, expiresAt: now() + ttlMs });
			return true;
		},
		async compareAndRenew(key, expectedToken, ttlMs) {
			const entry = liveEntry(key);
			if (!entry || entry.token !== expectedToken) return false;
			entry.expiresAt = now() + ttlMs;
			return true;
		},
		async compareAndDelete(key, expectedToken) {
			const entry = liveEntry(key);
			if (!entry || entry.token !== expectedToken) return false;
			entries.delete(key);
			return true;
		},
		remainingTtl(key) {
			const entry = liveEntry(key);
			return entry ? Math.max(0, entry.expiresAt - now()) : null;
		},
		keys() {
			for (const key of [...entries.keys()]) liveEntry(key);
			return [...entries.keys()];
		},
		clear() {
			entries.clear();
		},
	};
}
