import type { RedisPort } from "@cloudstorage/api/context";

type RedisEntry = { value: string; expiresAt?: number };

export type MemoryRedisPort = RedisPort & {
	keys(): string[];
	clear(): void;
};

export type MemoryRedisPortOptions = {
	now?: () => number;
};

/**
 * RedisPort 的内存实现：仅覆盖本仓库用到的命令与毫秒 TTL，供测试注入；
 * 不依赖真实 Redis，也不模拟 Lua（原子语法由服务层适配器测试单独覆盖）。
 */
export function createMemoryRedisPort(
	options: MemoryRedisPortOptions = {},
): MemoryRedisPort {
	const now = options.now ?? (() => Date.now());
	const store = new Map<string, RedisEntry>();

	function liveEntry(key: string): RedisEntry | null {
		const entry = store.get(key);
		if (!entry) return null;
		if (entry.expiresAt !== undefined && entry.expiresAt <= now()) {
			store.delete(key);
			return null;
		}
		return entry;
	}

	return {
		async ping() {
			return true;
		},
		async get(key) {
			return liveEntry(key)?.value ?? null;
		},
		async set(key, value, options) {
			store.set(key, {
				value,
				expiresAt: options?.px === undefined ? undefined : now() + options.px,
			});
		},
		async setNx(key, value, px) {
			if (liveEntry(key)) return false;
			store.set(key, { value, expiresAt: now() + px });
			return true;
		},
		async del(...keys) {
			for (const key of keys) store.delete(key);
		},
		async incr(key) {
			const current = Number(liveEntry(key)?.value ?? 0);
			const next = current + 1;
			store.set(key, { value: String(next) });
			return next;
		},
		async pexpire(key, milliseconds) {
			const entry = liveEntry(key);
			if (entry) entry.expiresAt = now() + milliseconds;
		},
		async pttl(key) {
			const entry = liveEntry(key);
			if (!entry) return -2;
			if (entry.expiresAt === undefined) return -1;
			return Math.max(0, entry.expiresAt - now());
		},
		keys() {
			for (const key of [...store.keys()]) liveEntry(key);
			return [...store.keys()];
		},
		clear() {
			store.clear();
		},
	};
}
