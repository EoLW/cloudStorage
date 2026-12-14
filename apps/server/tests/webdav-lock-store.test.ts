import { normalizeNameKey } from "@cloudstorage/api/lib/names";
import { lockKey } from "@cloudstorage/api/webdav";
import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";

import {
	createRedisLockStore,
	createWebdavLockStore,
} from "../src/webdav-lock-store";
import { createMemoryLockStore } from "./helpers/memory-lock-store";
import { createMemoryRedisPort } from "./helpers/memory-redis";

describe("LockStore 端口契约（内存实现）", () => {
	it("setIfAbsent 在锁不存在时取得，存活期间不覆盖且不改 TTL", async () => {
		let now = 1_000_000;
		const store = createMemoryLockStore({ now: () => now });
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		now += 400;
		expect(await store.setIfAbsent("webdav:lock:a", "token-b", 9000)).toBe(
			false,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(store.remainingTtl("webdav:lock:a")).toBe(600);
	});

	it("令牌匹配才续期：值不变、TTL 重置", async () => {
		let now = 1_000_000;
		const store = createMemoryLockStore({ now: () => now });
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		now += 400;
		expect(store.remainingTtl("webdav:lock:a")).toBe(600);
		expect(await store.compareAndRenew("webdav:lock:a", "token-a", 5000)).toBe(
			true,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(store.remainingTtl("webdav:lock:a")).toBe(5000);
	});

	it("令牌不符不得续期且 TTL/值不变", async () => {
		let now = 1_000_000;
		const store = createMemoryLockStore({ now: () => now });
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		now += 400;
		expect(await store.compareAndRenew("webdav:lock:a", "token-b", 5000)).toBe(
			false,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(store.remainingTtl("webdav:lock:a")).toBe(600);
		// 不存在的键同样不得被续期“复活”
		expect(
			await store.compareAndRenew("webdav:lock:missing", "token-a", 5000),
		).toBe(false);
		expect(await store.get("webdav:lock:missing")).toBeNull();
	});

	it("令牌不符不得删除", async () => {
		let now = 1_000_000;
		const store = createMemoryLockStore({ now: () => now });
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		now += 400;
		expect(await store.compareAndDelete("webdav:lock:a", "token-b")).toBe(
			false,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(store.remainingTtl("webdav:lock:a")).toBe(600);
		expect(await store.compareAndDelete("webdav:lock:missing", "token-a")).toBe(
			false,
		);
	});

	it("令牌匹配才删除", async () => {
		const now = 1_000_000;
		const store = createMemoryLockStore({ now: () => now });
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		expect(await store.compareAndDelete("webdav:lock:a", "token-a")).toBe(true);
		expect(await store.get("webdav:lock:a")).toBeNull();
		expect(store.remainingTtl("webdav:lock:a")).toBeNull();
		// 删除后可重新取得
		expect(await store.setIfAbsent("webdav:lock:a", "token-b", 1000)).toBe(
			true,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-b");
	});

	it("过期后可重新取得，旧令牌续期/删除均不得命中", async () => {
		let now = 1_000_000;
		const store = createMemoryLockStore({ now: () => now });
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		now += 1000;
		expect(await store.get("webdav:lock:a")).toBeNull();
		expect(await store.compareAndRenew("webdav:lock:a", "token-a", 5000)).toBe(
			false,
		);
		expect(await store.compareAndDelete("webdav:lock:a", "token-a")).toBe(
			false,
		);
		expect(await store.setIfAbsent("webdav:lock:a", "token-b", 1000)).toBe(
			true,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-b");
	});
});

describe("lockKey 规范化", () => {
	it("统一使用 webdav:lock: 前缀与 normalizeNameKey（trim + NFC + 小写）", () => {
		expect(lockKey([])).toBe("webdav:lock:");
		expect(lockKey(["Docs", "Caf\u00e9.txt"])).toBe(
			"webdav:lock:docs/caf\u00e9.txt",
		);
		expect(
			lockKey(["Docs", "Caf\u00e9.txt"]).slice("webdav:lock:".length),
		).toBe(
			[normalizeNameKey("Docs"), normalizeNameKey("Caf\u00e9.txt")].join("/"),
		);
		// 首尾空白与节点匹配同源：带尾随空格的路径段命中同一把锁。
		expect(lockKey(["Docs", " a.txt "])).toBe(lockKey(["docs", "a.txt"]));
		expect(lockKey(["Docs", "a.txt"])).toBe("webdav:lock:docs/a.txt");
	});

	it("大小写与 Unicode NFC/NFD 等价路径映射同一锁键", () => {
		const nfc = "Caf\u00e9.txt";
		const nfd = "Cafe\u0301.txt";
		expect(nfd).not.toBe(nfc);
		expect(lockKey(["Root", nfc])).toBe(lockKey(["ROOT", nfd]));
		expect(lockKey(["Root", nfc])).toBe(lockKey(["root", nfc.toUpperCase()]));
		expect(lockKey(["Root", nfc])).toBe("webdav:lock:root/caf\u00e9.txt");
		expect(lockKey(["Root", " Caf\u00e9.txt "])).toBe(
			"webdav:lock:root/caf\u00e9.txt",
		);
	});
});
type FakeEntry = { value: string; expiresAt: number | null };
type RecordedCall = { command: string; args: unknown[] };

function createFakeIoredisClient(options: { now?: () => number } = {}) {
	const now = options.now ?? (() => Date.now());
	const store = new Map<string, FakeEntry>();
	const calls: RecordedCall[] = [];
	function liveEntry(key: string): FakeEntry | null {
		const entry = store.get(key);
		if (!entry) return null;
		if (entry.expiresAt !== null && entry.expiresAt <= now()) {
			store.delete(key);
			return null;
		}
		return entry;
	}
	const client = {
		async get(key: string) {
			calls.push({ command: "get", args: [key] });
			return liveEntry(key)?.value ?? null;
		},
		async set(key: string, value: string, ...args: unknown[]) {
			calls.push({ command: "set", args: [key, value, ...args] });
			const nx = args.includes("NX");
			const pxIndex = args.indexOf("PX");
			const px = pxIndex >= 0 ? Number(args[pxIndex + 1]) : null;
			if (nx && liveEntry(key)) return null;
			store.set(key, {
				value,
				expiresAt: px === null ? null : now() + px,
			});
			return "OK";
		},
		async eval(script: string, _numkeys: number, ...args: unknown[]) {
			calls.push({ command: "eval", args: [script, ...args] });
			const key = String(args[0]);
			const expectedToken = String(args[1]);
			const entry = liveEntry(key);
			if (!entry || entry.value !== expectedToken) return 0;
			if (args.length >= 3) {
				entry.expiresAt = now() + Number(args[2]);
				return 1;
			}
			store.delete(key);
			return 1;
		},
		async del(...keys: string[]) {
			calls.push({ command: "del", args: keys });
			let removed = 0;
			for (const key of keys) {
				if (store.delete(key)) removed += 1;
			}
			return removed;
		},
	};
	function remainingTtl(key: string): number | null {
		const entry = liveEntry(key);
		if (!entry || entry.expiresAt === null) return null;
		return Math.max(0, entry.expiresAt - now());
	}
	return { client: client as unknown as Redis, calls, remainingTtl };
}

describe("Redis 锁实现（ioredis 适配器，Lua 原子比较）", () => {
	it("get 读取令牌，setIfAbsent 使用 SET NX PX 且不覆盖存活锁", async () => {
		let now = 1_000_000;
		const fake = createFakeIoredisClient({ now: () => now });
		const store = createRedisLockStore(fake.client);
		expect(await store.get("webdav:lock:a")).toBeNull();
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(fake.remainingTtl("webdav:lock:a")).toBe(1000);
		expect(fake.calls.find((call) => call.command === "set")?.args).toEqual([
			"webdav:lock:a",
			"token-a",
			"PX",
			1000,
			"NX",
		]);
		now += 400;
		expect(await store.setIfAbsent("webdav:lock:a", "token-b", 9000)).toBe(
			false,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(fake.remainingTtl("webdav:lock:a")).toBe(600);
	});

	it("compareAndRenew 走 Lua：令牌匹配才续期且值不变，不符时 TTL/值不变", async () => {
		let now = 1_000_000;
		const fake = createFakeIoredisClient({ now: () => now });
		const store = createRedisLockStore(fake.client);
		await store.setIfAbsent("webdav:lock:a", "token-a", 1000);
		now += 400;

		const beforeMatch = fake.calls.length;
		expect(await store.compareAndRenew("webdav:lock:a", "token-a", 5000)).toBe(
			true,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(fake.remainingTtl("webdav:lock:a")).toBe(5000);
		const matchCalls = fake.calls.slice(beforeMatch);
		expect(matchCalls.some((call) => call.command === "eval")).toBe(true);
		expect(matchCalls.some((call) => call.command === "set")).toBe(false);
		expect(matchCalls.some((call) => call.command === "del")).toBe(false);

		now += 300;
		const ttlBeforeMismatch = fake.remainingTtl("webdav:lock:a");
		const beforeMismatch = fake.calls.length;
		expect(await store.compareAndRenew("webdav:lock:a", "token-b", 9000)).toBe(
			false,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(fake.remainingTtl("webdav:lock:a")).toBe(ttlBeforeMismatch);
		const mismatchCalls = fake.calls.slice(beforeMismatch);
		expect(mismatchCalls.some((call) => call.command === "eval")).toBe(true);
		expect(mismatchCalls.some((call) => call.command === "set")).toBe(false);
		// 不存在的键也不得被“续期”复活
		expect(
			await store.compareAndRenew("webdav:lock:missing", "token-a", 5000),
		).toBe(false);
		expect(await store.get("webdav:lock:missing")).toBeNull();
	});

	it("compareAndDelete 走 Lua：令牌匹配才删除，不符时不删除", async () => {
		let now = 1_000_000;
		const fake = createFakeIoredisClient({ now: () => now });
		const store = createRedisLockStore(fake.client);
		await store.setIfAbsent("webdav:lock:a", "token-a", 1000);
		now += 400;

		const beforeMismatch = fake.calls.length;
		expect(await store.compareAndDelete("webdav:lock:a", "token-b")).toBe(
			false,
		);
		expect(await store.get("webdav:lock:a")).toBe("token-a");
		expect(fake.remainingTtl("webdav:lock:a")).toBe(600);
		const mismatchCalls = fake.calls.slice(beforeMismatch);
		expect(mismatchCalls.some((call) => call.command === "eval")).toBe(true);
		expect(mismatchCalls.some((call) => call.command === "del")).toBe(false);

		const beforeMatch = fake.calls.length;
		expect(await store.compareAndDelete("webdav:lock:a", "token-a")).toBe(true);
		expect(await store.get("webdav:lock:a")).toBeNull();
		expect(fake.remainingTtl("webdav:lock:a")).toBeNull();
		const matchCalls = fake.calls.slice(beforeMatch);
		expect(matchCalls.some((call) => call.command === "eval")).toBe(true);
		expect(matchCalls.some((call) => call.command === "del")).toBe(false);
		// 已删除/不存在的键返回 false
		expect(await store.compareAndDelete("webdav:lock:a", "token-a")).toBe(
			false,
		);
	});
});

describe("createWebdavLockStore 适配器选择与 RedisPort 回退", () => {
	it("优先使用 redisClient；缺失时回退 RedisPort；均为空返回 null", async () => {
		const fake = createFakeIoredisClient();
		const memoryRedis = createMemoryRedisPort();
		const fromClient = createWebdavLockStore({
			redisClient: fake.client,
			redis: memoryRedis,
		});
		expect(fromClient).not.toBeNull();
		expect(
			await fromClient?.setIfAbsent("webdav:lock:a", "token-a", 1000),
		).toBe(true);
		expect(fake.calls.some((call) => call.command === "set")).toBe(true);
		expect(memoryRedis.keys()).toEqual([]);

		const fallback = createWebdavLockStore({
			redisClient: null,
			redis: memoryRedis,
		});
		expect(fallback).not.toBeNull();
		expect(await fallback?.setIfAbsent("webdav:lock:b", "token-b", 1000)).toBe(
			true,
		);
		expect(memoryRedis.keys()).toEqual(["webdav:lock:b"]);
		expect(
			createWebdavLockStore({ redisClient: null, redis: null }),
		).toBeNull();
	});

	it("RedisPort 回退遵守令牌比较语义（get/setNx/set/del）", async () => {
		let now = 1_000_000;
		const redis = createMemoryRedisPort({ now: () => now });
		const store = createWebdavLockStore({ redisClient: null, redis });
		if (!store) throw new Error("预期构造出 RedisPort 回退 LockStore");
		expect(await store.setIfAbsent("webdav:lock:a", "token-a", 1000)).toBe(
			true,
		);
		now += 400;
		expect(await store.compareAndRenew("webdav:lock:a", "token-b", 5000)).toBe(
			false,
		);
		expect(await redis.get("webdav:lock:a")).toBe("token-a");
		expect(await redis.pttl("webdav:lock:a")).toBe(600);
		expect(await store.compareAndRenew("webdav:lock:a", "token-a", 5000)).toBe(
			true,
		);
		expect(await redis.pttl("webdav:lock:a")).toBe(5000);
		expect(await store.compareAndDelete("webdav:lock:a", "token-b")).toBe(
			false,
		);
		expect(await redis.get("webdav:lock:a")).toBe("token-a");
		expect(await store.compareAndDelete("webdav:lock:a", "token-a")).toBe(true);
		expect(await redis.get("webdav:lock:a")).toBeNull();
	});
});
