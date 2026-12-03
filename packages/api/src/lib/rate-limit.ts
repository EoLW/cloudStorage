import { sha256Hex } from "@cloudstorage/storage";

import type { RedisPort } from "../context";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;

function keyFor(kind: string, identifier: string, ip: string): string {
	return `auth:login:${kind}:${sha256Hex(`${identifier.toLowerCase()}|${ip}`).slice(0, 32)}`;
}

export async function checkLoginLocked(
	redis: RedisPort | null,
	identifier: string,
	ip: string,
): Promise<{ locked: boolean; retryAfterSeconds: number }> {
	if (!redis) return { locked: false, retryAfterSeconds: 0 };
	try {
		const ttl = await redis.pttl(keyFor("lock", identifier, ip));
		if (ttl > 0)
			return { locked: true, retryAfterSeconds: Math.ceil(ttl / 1000) };
	} catch {
		// Redis 不可用时登录限流降级为放行，但不会放宽其他安全校验。
	}
	return { locked: false, retryAfterSeconds: 0 };
}

export async function recordLoginFailure(
	redis: RedisPort | null,
	identifier: string,
	ip: string,
): Promise<void> {
	if (!redis) return;
	try {
		const failureKey = keyFor("fail", identifier, ip);
		const failures = await redis.incr(failureKey);
		if (failures === 1) await redis.pexpire(failureKey, WINDOW_MS);
		if (failures >= MAX_FAILURES) {
			const exponent = Math.min(failures - MAX_FAILURES, 5);
			const cooldown = Math.min(WINDOW_MS, 30_000 * 2 ** exponent);
			await redis.set(keyFor("lock", identifier, ip), "1", { px: cooldown });
		}
	} catch {
		// 限流状态写入失败不应阻断认证请求。
	}
}

export async function clearLoginFailures(
	redis: RedisPort | null,
	identifier: string,
	ip: string,
): Promise<void> {
	if (!redis) return;
	try {
		await redis.del(
			keyFor("fail", identifier, ip),
			keyFor("lock", identifier, ip),
		);
	} catch {
		// 忽略清理失败。
	}
}

export async function checkSharePasswordRateLimit(
	redis: RedisPort | null,
	shareId: string,
	ip: string,
): Promise<{ locked: boolean; retryAfterSeconds: number }> {
	if (!redis) return { locked: false, retryAfterSeconds: 0 };
	try {
		const ttl = await redis.pttl(
			`share:pw:lock:${shareId}:${sha256Hex(ip).slice(0, 16)}`,
		);
		if (ttl > 0)
			return { locked: true, retryAfterSeconds: Math.ceil(ttl / 1000) };
	} catch {
		// 忽略 Redis 故障。
	}
	return { locked: false, retryAfterSeconds: 0 };
}

export async function recordSharePasswordFailure(
	redis: RedisPort | null,
	shareId: string,
	ip: string,
): Promise<void> {
	if (!redis) return;
	try {
		const key = `share:pw:fail:${shareId}:${sha256Hex(ip).slice(0, 16)}`;
		const failures = await redis.incr(key);
		if (failures === 1) await redis.pexpire(key, WINDOW_MS);
		if (failures >= 10) {
			await redis.set(
				`share:pw:lock:${shareId}:${sha256Hex(ip).slice(0, 16)}`,
				"1",
				{ px: 5 * 60 * 1000 },
			);
		}
	} catch {
		// 忽略 Redis 故障。
	}
}
