import type { RedisPort } from "@cloudstorage/api/context";
import type { LockStore } from "@cloudstorage/api/webdav";
import type { Redis } from "ioredis";

/**
 * 适配器只用到 ioredis 的这三个命令；收窄类型便于测试注入假客户端。
 */
export type RedisLockClient = Pick<Redis, "get" | "set" | "eval">;

export type WebdavLockStoreSources = {
	redis: RedisPort | null;
	redisClient: RedisLockClient | null;
};

// 比较令牌后原子续期：GET == expectedToken 才 PEXPIRE，令牌不变。
const COMPARE_AND_RENEW_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0
`;

// 比较令牌后原子删除：GET == expectedToken 才 DEL。
const COMPARE_AND_DELETE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

/**
 * 真实 Redis 实现（服务接入层）：compare-and-renew / compare-and-delete 用 Lua 在 Redis 内
 * 原子完成；setIfAbsent 用 SET NX PX；get 用 GET。
 */
export function createRedisLockStore(client: RedisLockClient): LockStore {
	return {
		get(key) {
			return client.get(key);
		},
		async setIfAbsent(key, token, ttlMs) {
			const result = await client.set(key, token, "PX", ttlMs, "NX");
			return result === "OK";
		},
		async compareAndRenew(key, expectedToken, ttlMs) {
			const result = await client.eval(
				COMPARE_AND_RENEW_SCRIPT,
				1,
				key,
				expectedToken,
				ttlMs,
			);
			return Number(result) === 1;
		},
		async compareAndDelete(key, expectedToken) {
			const result = await client.eval(
				COMPARE_AND_DELETE_SCRIPT,
				1,
				key,
				expectedToken,
			);
			return Number(result) === 1;
		},
	};
}

/**
 * 无 ioredis 客户端时的回退实现：只用于兼容既有测试/降级场景（deps.redis 为内存或
 * RedisPort 实现），以 get/setNx/set/del 拼出语义等价但非原子的比较操作；
 * 生产路径由 createRedisLockStore 的 Lua 保证原子性。
 */
export function createRedisPortLockStore(redis: RedisPort): LockStore {
	return {
		get(key) {
			return redis.get(key);
		},
		setIfAbsent(key, token, ttlMs) {
			return redis.setNx(key, token, ttlMs);
		},
		async compareAndRenew(key, expectedToken, ttlMs) {
			const current = await redis.get(key);
			if (current !== expectedToken) return false;
			await redis.set(key, expectedToken, { px: ttlMs });
			return true;
		},
		async compareAndDelete(key, expectedToken) {
			const current = await redis.get(key);
			if (current !== expectedToken) return false;
			await redis.del(key);
			return true;
		},
	};
}

/**
 * 接入层构造 WebDAV 锁存储：
 * - 有 ioredis 客户端（生产）→ Lua 原子实现；
 * - 仅剩 RedisPort（既有集成测试注入内存 Redis）→ 回退实现；
 * - 两者都缺失 → null，由调用方按既有文案返回 500，不静默放行。
 */
export function createWebdavLockStore(
	sources: WebdavLockStoreSources,
): LockStore | null {
	if (sources.redisClient) return createRedisLockStore(sources.redisClient);
	if (sources.redis) return createRedisPortLockStore(sources.redis);
	return null;
}
