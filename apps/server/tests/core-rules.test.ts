import type { RedisPort } from "@cloudstorage/api/context";
import {
	appendUniqueSuffix,
	normalizeNameKey,
	validateNodeName,
} from "@cloudstorage/api/lib/names";
import { validatePasswordPolicy } from "@cloudstorage/api/lib/passwords";
import { evaluateQuota } from "@cloudstorage/api/lib/quota";
import {
	checkLoginLocked,
	clearLoginFailures,
	recordLoginFailure,
} from "@cloudstorage/api/lib/rate-limit";
import {
	buildShareCookie,
	isValidShareCookie,
	readCookie,
	resolveShareExpiry,
} from "@cloudstorage/api/lib/shares";
import {
	assertInsideBasePath,
	generateObjectKey,
	hashPassword,
	joinObjectKey,
	passwordFingerprint,
	randomToken,
	sanitizeBasePath,
	sha256Hex,
	verifyPasswordHash,
} from "@cloudstorage/storage";
import { describe, expect, it } from "vitest";

class MemoryRedis implements RedisPort {
	private values = new Map<
		string,
		{ value: string; expiresAt: number | null }
	>();

	async ping(): Promise<boolean> {
		return true;
	}

	async get(key: string): Promise<string | null> {
		const entry = this.values.get(key);
		if (!entry) return null;
		if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
			this.values.delete(key);
			return null;
		}
		return entry.value;
	}

	async set(
		key: string,
		value: string,
		options?: { px?: number },
	): Promise<void> {
		this.values.set(key, {
			value,
			expiresAt: options?.px ? Date.now() + options.px : null,
		});
	}

	async setNx(key: string, value: string, px: number): Promise<boolean> {
		const existing = await this.get(key);
		if (existing !== null) return false;
		await this.set(key, value, { px });
		return true;
	}

	async del(...keys: string[]): Promise<void> {
		for (const key of keys) this.values.delete(key);
	}

	async incr(key: string): Promise<number> {
		const current = Number((await this.get(key)) ?? "0") + 1;
		const entry = this.values.get(key);
		this.values.set(key, {
			value: String(current),
			expiresAt: entry?.expiresAt ?? null,
		});
		return current;
	}

	async pexpire(key: string, milliseconds: number): Promise<void> {
		const entry = this.values.get(key);
		if (!entry) return;
		entry.expiresAt = Date.now() + milliseconds;
	}

	async pttl(key: string): Promise<number> {
		const entry = this.values.get(key);
		if (!entry) return -2;
		if (entry.expiresAt === null) return -1;
		return Math.max(-2, entry.expiresAt - Date.now());
	}
}

describe("路径与对象键安全", () => {
	it("拒绝越出基础路径的对象键", () => {
		expect(() => assertInsideBasePath("drive", "../etc/passwd")).toThrow(
			"对象键越界",
		);
		expect(() => assertInsideBasePath("drive", "other/file.txt")).toThrow(
			"对象键越界",
		);
		expect(() =>
			assertInsideBasePath("drive", "/drive/file.txt"),
		).not.toThrow();
	});

	it("规范化基础路径并拒绝上级目录", () => {
		expect(sanitizeBasePath("/drive//photos/")).toBe("drive/photos");
		expect(() => sanitizeBasePath("../drive")).toThrow("基础路径");
		expect(joinObjectKey("drive", "a/b.txt")).toBe("drive/a/b.txt");
	});

	it("生成 Unix 毫秒加随机值加扩展名的物理键", () => {
		const key = generateObjectKey(".TXT");
		expect(key).toMatch(/^\d+-[a-f0-9]{16}\.txt$/);
		expect(generateObjectKey(null)).toMatch(/^\d+-[a-f0-9]{16}$/);
	});
});

describe("展示名重名归一化", () => {
	it("按 trim、Unicode NFC 与大小写不敏感识别重名", () => {
		const composed = "caf\u00e9.txt";
		const decomposed = "cafe\u0301.txt";
		expect(normalizeNameKey(composed)).toBe(normalizeNameKey(decomposed));
		expect(normalizeNameKey("Report.PDF")).toBe(normalizeNameKey("report.pdf"));
		// 首尾空白与节点写入的 trim 语义同源：空白写法命中同一匹配键。
		expect(normalizeNameKey("  Report.PDF  ")).toBe(
			normalizeNameKey("report.pdf"),
		);
	});

	it("拒绝非法展示名", () => {
		expect(() => validateNodeName("a/b")).toThrow("斜杠");
		expect(() => validateNodeName("..")).toThrow();
		expect(() => validateNodeName("a\u0000b")).toThrow();
		expect(validateNodeName("  报告 2026.pdf  ").name).toBe("报告 2026.pdf");
	});

	it("保留扩展名追加重名后缀", () => {
		expect(appendUniqueSuffix("报告.pdf", new Set(["报告.pdf"]))).toBe(
			"报告 (1).pdf",
		);
		expect(appendUniqueSuffix("README", new Set(["readme"]))).toBe(
			"README (1)",
		);
		expect(appendUniqueSuffix("a.txt", new Set())).toBe("a.txt");
	});
});

describe("密码策略", () => {
	it("拒绝常见弱密码与相似密码", () => {
		expect(() => validatePasswordPolicy("12345678")).toThrow("常见");
		expect(() =>
			validatePasswordPolicy("endmyworld123", { username: "endmyworld" }),
		).toThrow("相似");
		expect(() =>
			validatePasswordPolicy("cyx.emw@qq.com", { email: "cyx.emw@qq.com" }),
		).toThrow();
	});

	it("接受长度与复杂度合适的密码", () => {
		expect(() =>
			validatePasswordPolicy("Correct-Horse-Battery-9", {
				username: "endmyworld",
			}),
		).not.toThrow();
		expect(() => validatePasswordPolicy("short")).toThrow("8");
		expect(() => validatePasswordPolicy(`${"a".repeat(257)}`)).toThrow("256");
	});
});

describe("配额预检", () => {
	it("系统配额不足时返回存储空间不足", () => {
		const result = evaluateQuota({
			size: 6,
			usedBytes: 95,
			systemQuotaBytes: 100,
		});
		expect(result).toEqual({ ok: false, message: "存储空间不足" });
	});

	it("单连接配额与单文件上限生效", () => {
		expect(
			evaluateQuota({
				size: 10,
				usedBytes: 0,
				systemQuotaBytes: null,
				connectionQuotaBytes: 5,
				connectionUsedBytes: 0,
			}).message,
		).toBe("存储空间不足");
		expect(
			evaluateQuota({
				size: 10,
				usedBytes: 0,
				systemQuotaBytes: null,
				maxFileSizeBytes: 5,
			}).message,
		).toBe("文件大小超过系统限制");
		expect(
			evaluateQuota({ size: 1, usedBytes: 0, systemQuotaBytes: 100 }).ok,
		).toBe(true);
	});
});

describe("分享有效期与会话", () => {
	it("当天有效期按 Asia/Shanghai 到 23:59:59", () => {
		const now = new Date("2026-12-03T16:30:00.000Z");
		const expires = resolveShareExpiry("today", now);
		expect(expires?.toISOString()).toBe("2026-12-04T15:59:59.000Z");
	});

	it("30 分钟、7 天、30 天与永久有效期", () => {
		const now = new Date("2026-12-03T00:00:00.000Z");
		expect(resolveShareExpiry("30m", now)?.toISOString()).toBe(
			"2026-12-03T00:30:00.000Z",
		);
		expect(resolveShareExpiry("7d", now)?.toISOString()).toBe(
			"2026-12-10T00:00:00.000Z",
		);
		expect(resolveShareExpiry("30d", now)?.toISOString()).toBe(
			"2027-01-02T00:00:00.000Z",
		);
		expect(resolveShareExpiry("forever", now)).toBeNull();
	});

	it("访客会话签名绑定分享与密码指纹", () => {
		const secret = "test-secret-for-share-session";
		const fingerprint = passwordFingerprint("scrypt$salt$hash");
		const cookie = buildShareCookie({
			shareId: "share_1",
			secret,
			fingerprint,
			secure: true,
			now: new Date("2026-12-03T00:00:00.000Z"),
		});
		expect(cookie.name).toBe("share_sess_share_1");
		const header = `${cookie.name}=${cookie.value}`;
		expect(readCookie(header, cookie.name)).toBe(cookie.value.split(";")[0]);
		expect(
			isValidShareCookie({
				shareId: "share_1",
				cookieValue: cookie.value.split(";")[0],
				secret,
				fingerprint,
				now: new Date("2026-12-03T00:10:00.000Z"),
			}),
		).toBe(true);
		expect(
			isValidShareCookie({
				shareId: "share_1",
				cookieValue: cookie.value.split(";")[0],
				secret,
				fingerprint: passwordFingerprint("different"),
			}),
		).toBe(false);
		expect(
			isValidShareCookie({
				shareId: "share_2",
				cookieValue: cookie.value.split(";")[0],
				secret,
				fingerprint,
			}),
		).toBe(false);
	});

	it("令牌随机且只存哈希", () => {
		const token = randomToken(32);
		expect(token.length).toBeGreaterThanOrEqual(40);
		expect(token).not.toBe(randomToken(32));
		expect(sha256Hex(token)).toHaveLength(64);
		expect(sha256Hex(token)).not.toContain(token);
	});
});

describe("分享密码哈希", () => {
	it("scrypt 哈希可校验且每次盐不同", async () => {
		const first = await hashPassword("sharePass123");
		const second = await hashPassword("sharePass123");
		expect(first).not.toBe(second);
		expect(await verifyPasswordHash("sharePass123", first)).toBe(true);
		expect(await verifyPasswordHash("wrong", first)).toBe(false);
		expect(await verifyPasswordHash("sharePass123", null)).toBe(false);
	});
});

describe("登录限流", () => {
	it("15 分钟内失败 5 次后进入冷却，成功登录可清除", async () => {
		const redis = new MemoryRedis();
		for (let index = 0; index < 4; index += 1) {
			await recordLoginFailure(redis, "endmyworld", "127.0.0.1");
		}
		expect(
			(await checkLoginLocked(redis, "endmyworld", "127.0.0.1")).locked,
		).toBe(false);
		await recordLoginFailure(redis, "endmyworld", "127.0.0.1");
		const locked = await checkLoginLocked(redis, "endmyworld", "127.0.0.1");
		expect(locked.locked).toBe(true);
		expect(locked.retryAfterSeconds).toBeGreaterThan(0);
		await clearLoginFailures(redis, "endmyworld", "127.0.0.1");
		expect(
			(await checkLoginLocked(redis, "endmyworld", "127.0.0.1")).locked,
		).toBe(false);
	});

	it("不同 IP 的失败计数相互隔离", async () => {
		const redis = new MemoryRedis();
		for (let index = 0; index < 5; index += 1) {
			await recordLoginFailure(redis, "endmyworld", "10.0.0.1");
		}
		expect(
			(await checkLoginLocked(redis, "endmyworld", "10.0.0.1")).locked,
		).toBe(true);
		expect(
			(await checkLoginLocked(redis, "endmyworld", "10.0.0.2")).locked,
		).toBe(false);
	});
});
