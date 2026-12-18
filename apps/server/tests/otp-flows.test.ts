import "../src/load-env";

import { randomUUID } from "node:crypto";
import type {
	Context as ApiContext,
	MailMessage,
	RedisPort,
} from "@cloudstorage/api/context";
import {
	generateNumericOtp,
	hashOtp,
	OTP_COOLDOWN_MS,
	OTP_MAX_ATTEMPTS,
	OTP_TTL_MS,
	verifyOtpHash,
} from "@cloudstorage/api/lib/otp";
import { adminRouter } from "@cloudstorage/api/routers/admin";
import { authRouter } from "@cloudstorage/api/routers/auth";
import { sharesRouter } from "@cloudstorage/api/routers/shares";
import { createAuth, hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	adminInvites,
	appSettings,
	auditLogs,
	createDb,
	type Database,
	driveNodes,
	emailVerificationTokens,
	eq,
	inArray,
	passwordResetTokens,
	session,
	shareLinks,
	user,
} from "@cloudstorage/db";
import { call, ORPCError } from "@orpc/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import type { Services } from "../src/services";
import { createMemoryStorageService } from "./helpers/memory-ports";

const TEST_SECRET = "m3-test-better-auth-secret-key-0123456789abcdef";
const TEST_ENCRYPTION_KEY = "m3-test-storage-encryption-key-0123456789";
const databaseUrl = process.env.DATABASE_URL ?? "";

function createMemoryRedisPort(): RedisPort {
	const store = new Map<string, { value: string; expiresAt?: number }>();
	const isExpired = (key: string) => {
		const entry = store.get(key);
		if (!entry) return true;
		if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
			store.delete(key);
			return true;
		}
		return false;
	};
	return {
		async ping() {
			return true;
		},
		async get(key) {
			if (isExpired(key)) return null;
			return store.get(key)?.value ?? null;
		},
		async set(key, value, options) {
			store.set(key, {
				value,
				expiresAt: options?.px ? Date.now() + options.px : undefined,
			});
		},
		async setNx(key, value, px) {
			if (!isExpired(key)) return false;
			store.set(key, { value, expiresAt: Date.now() + px });
			return true;
		},
		async del(...keys) {
			for (const key of keys) store.delete(key);
		},
		async incr(key) {
			const current = isExpired(key) ? 0 : Number(store.get(key)?.value ?? 0);
			const next = current + 1;
			store.set(key, { value: String(next) });
			return next;
		},
		async pexpire(key, ms) {
			const entry = store.get(key);
			if (entry) entry.expiresAt = Date.now() + ms;
		},
		async pttl(key) {
			if (isExpired(key)) return -2;
			const entry = store.get(key);
			if (!entry?.expiresAt) return -1;
			return Math.max(0, entry.expiresAt - Date.now());
		},
	};
}

function extractOtpFromMail(mail: MailMessage | undefined): string {
	if (!mail) {
		throw new Error("邮件不存在，无法提取验证码");
	}
	const match = (mail.text ?? "").match(/\b(\d{6})\b/);
	if (!match?.[1]) {
		throw new Error(`邮件纯文本正文中未找到 6 位验证码: ${mail.text ?? ""}`);
	}
	return match[1];
}

function wrongCodeFor(code: string): string {
	return code === "000000" ? "111111" : "000000";
}

function assertNoSiteLinks(mail: MailMessage | undefined): void {
	if (!mail) {
		throw new Error("邮件不存在");
	}
	const text = mail.text ?? "";
	const html = mail.html ?? "";
	expect(text).not.toMatch(/https?:\/\//i);
	expect(html).not.toMatch(/https?:\/\//i);
	expect(text).not.toMatch(/\?token=/i);
	expect(html).not.toMatch(/\?token=/i);
	expect(text).not.toMatch(/\/invite\/[A-Za-z0-9_-]{8,}/);
	expect(html).not.toMatch(/\/invite\/[A-Za-z0-9_-]{8,}/);
}

describe("M3 6 位数字 OTP 认证流程与去域名链接", () => {
	let db: Database;
	let originalSmtpRow: typeof appSettings.$inferSelect | null = null;
	const createdUserIds = new Set<string>();
	const createdInviteEmails = new Set<string>();
	const createdNodeIds = new Set<string>();
	const createdShareIds = new Set<string>();

	let sentMails: MailMessage[] = [];
	let failNextDirectMail = false;

	function makeServices(): Services {
		const storage = createMemoryStorageService();
		const redis = createMemoryRedisPort();
		const env: Services["env"] = {
			NODE_ENV: "test",
			PORT: "3000",
			WEB_PORT: "3001",
			BETTER_AUTH_SECRET: TEST_SECRET,
			CORS_ORIGIN: "*",
			COOKIE_SECURE: "auto",
			API_URL: "",
			API_INTERNAL_URL: "http://127.0.0.1:3000",
			DATABASE_URL: databaseUrl,
			REDIS_URL: "redis://127.0.0.1:6379",
			STORAGE_ROOT: storage.rootDir,
			STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
		};
		const auth = createAuth(env, db);
		const mailer: Services["mailer"] = {
			async send(message: MailMessage) {
				if (failNextDirectMail) {
					failNextDirectMail = false;
					throw new Error("simulated smtp connection failure");
				}
				sentMails.push(message);
			},
			async verify() {
				return { ok: true, message: "ok" };
			},
		} as unknown as Services["mailer"];

		return {
			env,
			db,
			auth,
			redis,
			redisClient: null,
			queue: {
				async enqueue(name, payload) {
					if (name === "mail.send") {
						sentMails.push(payload as unknown as MailMessage);
					}
					return undefined;
				},
				async health() {
					return true;
				},
			},
			queueConnection: null as unknown as Services["queueConnection"],
			mailer,
			storage,
			async close() {},
		};
	}

	function makeContext(opts: {
		services?: Services;
		userRow?: typeof user.$inferSelect | null;
		headers?: Headers;
		now?: () => Date;
	}): ApiContext {
		const services = opts.services ?? makeServices();
		const u = opts.userRow ?? null;
		return {
			db,
			auth: services.auth,
			session: u
				? ({
						user: { id: u.id, email: u.email, name: u.name },
						session: { id: `sess_${u.id}`, userId: u.id },
					} as unknown as NonNullable<ApiContext["session"]>)
				: null,
			user: u
				? {
						id: u.id,
						name: u.name,
						email: u.email,
						emailVerified: u.emailVerified,
						username: u.username,
						displayUsername: u.displayUsername,
						role: u.role === "founder" ? "founder" : "admin",
						mustChangePassword: u.mustChangePassword,
						disabled: u.disabled,
						createdAt: u.createdAt.toISOString(),
						updatedAt: u.updatedAt.toISOString(),
					}
				: null,
			requestHeaders: opts.headers ?? new Headers(),
			setCookie: () => undefined,
			ip: "127.0.0.1",
			requestId: `req_${randomUUID()}`,
			env: {
				BETTER_AUTH_SECRET: TEST_SECRET,
				STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY,
				NODE_ENV: "test",
				COOKIE_SECURE: "auto",
			},
			storage: services.storage,
			queue: services.queue,
			mailer: services.mailer,
			redis: services.redis,
			now: opts.now ?? (() => new Date()),
		};
	}

	async function createUserFixture(
		opts: {
			role?: "founder" | "admin";
			emailVerified?: boolean;
			disabled?: boolean;
			password?: string;
		} = {},
	) {
		const tag = randomUUID().replace(/-/g, "").slice(0, 12);
		const id = `usr_otp_${tag}`;
		const email = `otp-${tag}@example.test`;
		const username = `otp_${tag}`;
		const password = opts.password ?? "InitialPass!123";
		const passwordHash = await hashAuthPassword(password);
		const now = new Date();
		const [inserted] = await db
			.insert(user)
			.values({
				id,
				name: `User ${tag}`,
				email,
				emailVerified: opts.emailVerified ?? true,
				username,
				displayUsername: username,
				role: opts.role ?? "admin",
				mustChangePassword: false,
				disabled: opts.disabled ?? false,
				createdAt: now,
				updatedAt: now,
			})
			.returning();
		if (!inserted) throw new Error("failed to insert test user");
		createdUserIds.add(id);

		await db.insert(account).values({
			id: `acc_${tag}`,
			accountId: id,
			providerId: "credential",
			userId: id,
			password: passwordHash,
			createdAt: now,
			updatedAt: now,
		});
		return { userRow: inserted, password };
	}

	async function insertSessionForUser(userId: string): Promise<string> {
		const sid = `sess_${randomUUID().replace(/-/g, "")}`;
		const token = `tok_${randomUUID().replace(/-/g, "")}`;
		await db.insert(session).values({
			id: sid,
			userId,
			token,
			expiresAt: new Date(Date.now() + 60 * 60_000),
		});
		return sid;
	}

	async function loginHeadersFor(
		services: Services,
		identifier: string,
		password: string,
	): Promise<Headers> {
		const app = createApp(services);
		const res = await app.request("http://localhost:3000/rpc/auth/login", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ json: { identifier, password } }),
		});
		expect(res.status).toBe(200);
		const cookies = res.headers.getSetCookie?.() ?? [];
		const pair = cookies.map((c) => c.split(";")[0]).join("; ");
		return new Headers({ cookie: pair });
	}

	async function setSmtpConfig(configured: boolean): Promise<void> {
		if (!configured) {
			await db.delete(appSettings).where(eq(appSettings.key, "smtp"));
			return;
		}
		await db
			.insert(appSettings)
			.values({
				key: "smtp",
				value: {
					host: "127.0.0.1",
					port: 2525,
					secure: false,
					user: "",
					fromEmail: "noreply@example.test",
					fromName: "CloudStorage Test",
					passwordEncrypted: null,
				},
				updatedAt: new Date(),
			})
			.onConflictDoUpdate({
				target: appSettings.key,
				set: {
					value: {
						host: "127.0.0.1",
						port: 2525,
						secure: false,
						user: "",
						fromEmail: "noreply@example.test",
						fromName: "CloudStorage Test",
						passwordEncrypted: null,
					},
					updatedAt: new Date(),
				},
			});
	}

	beforeAll(async () => {
		if (!databaseUrl) {
			throw new Error("DATABASE_URL 未设置，无法运行 OTP 集成测试");
		}
		db = createDb({ DATABASE_URL: databaseUrl });
		const rows = await db
			.select()
			.from(appSettings)
			.where(eq(appSettings.key, "smtp"))
			.limit(1);
		originalSmtpRow = rows[0] ?? null;
	});

	afterEach(() => {
		sentMails = [];
		failNextDirectMail = false;
	});

	afterAll(async () => {
		if (originalSmtpRow) {
			await db
				.insert(appSettings)
				.values(originalSmtpRow)
				.onConflictDoUpdate({
					target: appSettings.key,
					set: {
						value: originalSmtpRow.value,
						updatedAt: originalSmtpRow.updatedAt,
					},
				});
		} else {
			await db.delete(appSettings).where(eq(appSettings.key, "smtp"));
		}

		if (createdShareIds.size > 0) {
			await db
				.delete(shareLinks)
				.where(inArray(shareLinks.id, [...createdShareIds]));
		}
		if (createdNodeIds.size > 0) {
			await db
				.delete(driveNodes)
				.where(inArray(driveNodes.id, [...createdNodeIds]));
		}
		if (createdInviteEmails.size > 0) {
			await db
				.delete(adminInvites)
				.where(inArray(adminInvites.email, [...createdInviteEmails]));
		}
		if (createdUserIds.size > 0) {
			const ids = [...createdUserIds];
			await db.delete(auditLogs).where(inArray(auditLogs.actorId, ids));
			await db.delete(session).where(inArray(session.userId, ids));
			await db.delete(user).where(inArray(user.id, ids));
		}

		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	});

	it("generateNumericOtp 与 hashOtp/verifyOtpHash 使用 CSPRNG 6 位数字与作用域加盐 HMAC", () => {
		const code = generateNumericOtp();
		expect(code).toMatch(/^\d{6}$/);

		const hashA = hashOtp({
			secret: TEST_SECRET,
			purpose: "password_reset",
			email: "Admin@Example.COM",
			recordId: "prt_1",
			code,
		});
		const hashB = hashOtp({
			secret: TEST_SECRET,
			purpose: "password_reset",
			email: "admin@example.com",
			recordId: "prt_1",
			code,
		});
		expect(hashA).toMatch(/^v1:[0-9a-f]{32}:[0-9a-f]{64}$/);
		expect(hashA).not.toBe(hashB);
		expect(hashA).not.toContain(code);

		expect(
			verifyOtpHash({
				secret: TEST_SECRET,
				purpose: "password_reset",
				email: "admin@example.com",
				recordId: "prt_1",
				code,
				tokenHash: hashA,
			}),
		).toBe(true);

		expect(
			verifyOtpHash({
				secret: TEST_SECRET,
				purpose: "change_email",
				email: "admin@example.com",
				recordId: "prt_1",
				code,
				tokenHash: hashA,
			}),
		).toBe(false);

		expect(
			verifyOtpHash({
				secret: TEST_SECRET,
				purpose: "password_reset",
				email: "other@example.com",
				recordId: "prt_1",
				code,
				tokenHash: hashA,
			}),
		).toBe(false);

		expect(
			verifyOtpHash({
				secret: TEST_SECRET,
				purpose: "password_reset",
				email: "admin@example.com",
				recordId: "prt_2",
				code,
				tokenHash: hashA,
			}),
		).toBe(false);
	});

	it("change_email：生成 6 位哈希 OTP、10 分钟 TTL、60s 冷却不部分改写资料、重发作废旧码、5 次熔断及清理旧会话", async () => {
		const { userRow, password } = await createUserFixture();
		const services = makeServices();
		const headers = await loginHeadersFor(services, userRow.email, password);
		await insertSessionForUser(userRow.id);

		let nowMs = Date.now();
		const clock = () => new Date(nowMs);
		const targetEmail = `new-${randomUUID().slice(0, 8)}@example.test`;

		const res1 = await call(
			authRouter.updateProfile,
			{
				name: "Updated Name",
				email: targetEmail,
				currentPassword: password,
			},
			{
				context: makeContext({ services, userRow, headers, now: clock }),
			},
		);
		expect(res1).toEqual({ ok: true, emailVerificationRequired: true });
		expect(sentMails).toHaveLength(1);
		const mail1 = sentMails[0];
		assertNoSiteLinks(mail1);
		const otp1 = extractOtpFromMail(mail1);

		// DB 仅保存 HMAC 哈希，绝不存明文 OTP
		const tokenRows1 = await db
			.select()
			.from(emailVerificationTokens)
			.where(eq(emailVerificationTokens.email, targetEmail));
		expect(tokenRows1).toHaveLength(1);
		const tokenRow1 = tokenRows1[0];
		if (!tokenRow1) throw new Error("missing tokenRow1");
		expect(tokenRow1.tokenHash).toMatch(/^v1:[0-9a-f]{32}:[0-9a-f]{64}$/);
		expect(tokenRow1.tokenHash).not.toContain(otp1);
		expect(tokenRow1.expiresAt.getTime() - nowMs).toBe(OTP_TTL_MS.change_email);

		// 60 秒冷却期内再次请求被 429 拒绝，且不会部分修改 name
		nowMs += 30_000;
		await expect(
			call(
				authRouter.updateProfile,
				{
					name: "Should Not Mutate",
					email: targetEmail,
					currentPassword: password,
				},
				{
					context: makeContext({ services, userRow, headers, now: clock }),
				},
			),
		).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
		const [userAfterCooldown] = await db
			.select()
			.from(user)
			.where(eq(user.id, userRow.id))
			.limit(1);
		expect(userAfterCooldown?.name).toBe("Updated Name");

		// 冷却结束后重发，旧验证码立即作废
		nowMs += OTP_COOLDOWN_MS;
		await call(
			authRouter.updateProfile,
			{ email: targetEmail, currentPassword: password },
			{ context: makeContext({ services, userRow, headers, now: clock }) },
		);
		expect(sentMails).toHaveLength(2);
		const mail2 = sentMails[1];
		assertNoSiteLinks(mail2);
		const otp2 = extractOtpFromMail(mail2);

		const [oldRow] = await db
			.select()
			.from(emailVerificationTokens)
			.where(eq(emailVerificationTokens.id, tokenRow1.id));
		expect(oldRow?.invalidatedAt).not.toBeNull();

		// 旧 OTP 不可用（注意用新邮箱再测过 10 分钟过期前先验证旧码不工作）
		await expect(
			call(
				authRouter.verifyEmail,
				{ email: targetEmail, code: otp1 },
				{ context: makeContext({ services, now: clock }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 10 分钟内有效，超过 10 分钟过期
		nowMs += OTP_TTL_MS.change_email + 1000;
		await expect(
			call(
				authRouter.verifyEmail,
				{ email: targetEmail, code: otp2 },
				{ context: makeContext({ services, now: clock }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 再次发送新验证码，测试 5 次错误熔断
		nowMs += OTP_COOLDOWN_MS;
		await call(
			authRouter.updateProfile,
			{ email: targetEmail, currentPassword: password },
			{ context: makeContext({ services, userRow, headers, now: clock }) },
		);
		const otp3 = extractOtpFromMail(sentMails[2]);
		const bad3 = wrongCodeFor(otp3);

		for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
			await expect(
				call(
					authRouter.verifyEmail,
					{ email: targetEmail, code: bad3 },
					{ context: makeContext({ services, now: clock }) },
				),
			).rejects.toBeInstanceOf(ORPCError);
		}
		// 第 6 次使用正确 OTP 已被作废
		await expect(
			call(
				authRouter.verifyEmail,
				{ email: targetEmail, code: otp3 },
				{ context: makeContext({ services, now: clock }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 再重新获取并验证成功，确认清理全部 session 且记录审计无明文 OTP
		nowMs += OTP_COOLDOWN_MS;
		await call(
			authRouter.updateProfile,
			{ email: targetEmail, currentPassword: password },
			{ context: makeContext({ services, userRow, headers, now: clock }) },
		);
		const otp4 = extractOtpFromMail(sentMails[3]);
		const verifyResult = await call(
			authRouter.verifyEmail,
			{ email: targetEmail, code: otp4 },
			{ context: makeContext({ services, now: clock }) },
		);
		expect(verifyResult).toEqual({ ok: true });

		const [updatedUser] = await db
			.select()
			.from(user)
			.where(eq(user.id, userRow.id));
		expect(updatedUser?.email).toBe(targetEmail);
		expect(updatedUser?.emailVerified).toBe(true);

		const remainingSessions = await db
			.select()
			.from(session)
			.where(eq(session.userId, userRow.id));
		expect(remainingSessions).toHaveLength(0);

		const audits = await db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.actorId, userRow.id));
		const verifyAudit = audits.find((a) => a.action === "auth.verify_email");
		expect(verifyAudit).toBeDefined();
		expect(JSON.stringify(audits)).not.toContain(otp4);
	});

	it("password_reset：防枚举静默返回、HTTP 429 冷却、10 分钟 TTL、弱密码不烧码、5 次熔断与清理会话", async () => {
		const { userRow } = await createUserFixture();
		const unverified = await createUserFixture({ emailVerified: false });
		const disabled = await createUserFixture({ disabled: true });
		const services = makeServices();
		const app = createApp(services);

		// 1. 未知 / 未验证 / 停用邮箱重复请求均返回 200，且 0 封邮件（不泄露冷却）
		for (const probeEmail of [
			`unknown-${randomUUID().slice(0, 6)}@example.test`,
			unverified.userRow.email,
			disabled.userRow.email,
		]) {
			for (let r = 0; r < 2; r += 1) {
				const res = await app.request(
					"http://localhost:3000/rpc/auth/requestPasswordReset",
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ json: { email: probeEmail } }),
					},
				);
				expect(res.status).toBe(200);
			}
		}
		expect(sentMails).toHaveLength(0);

		// 2. 真实 HTTP 路径验证 60s 冷却返回 429
		const req1 = await app.request(
			"http://localhost:3000/rpc/auth/requestPasswordReset",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ json: { email: userRow.email.toUpperCase() } }),
			},
		);
		expect(req1.status).toBe(200);
		expect(sentMails).toHaveLength(1);
		assertNoSiteLinks(sentMails[0]);
		const otp1 = extractOtpFromMail(sentMails[0]);

		const req2 = await app.request(
			"http://localhost:3000/rpc/auth/requestPasswordReset",
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ json: { email: userRow.email } }),
			},
		);
		expect(req2.status).toBe(429);
		expect(sentMails).toHaveLength(1);

		// 3. 弱密码被拒绝且不消耗有效 OTP
		await expect(
			call(
				authRouter.resetPassword,
				{ email: userRow.email, code: otp1, newPassword: "password123" },
				{ context: makeContext({ services }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		const [stillActiveRow] = await db
			.select()
			.from(passwordResetTokens)
			.where(eq(passwordResetTokens.userId, userRow.id));
		expect(stillActiveRow?.usedAt).toBeNull();
		expect(stillActiveRow?.failedAttempts).toBe(0);

		// 4. 超过 10 分钟 TTL 失效
		let nowMs = Date.now() + OTP_TTL_MS.password_reset + 1000;
		const clock = () => new Date(nowMs);
		await expect(
			call(
				authRouter.resetPassword,
				{ email: userRow.email, code: otp1, newPassword: "StrongReset!123" },
				{ context: makeContext({ services, now: clock }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 5. 重发后测试 5 次错误熔断
		nowMs += OTP_COOLDOWN_MS;
		await call(
			authRouter.requestPasswordReset,
			{ email: userRow.email },
			{ context: makeContext({ services, now: clock }) },
		);
		const otp2 = extractOtpFromMail(sentMails[1]);
		const bad2 = wrongCodeFor(otp2);
		for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
			await expect(
				call(
					authRouter.resetPassword,
					{ email: userRow.email, code: bad2, newPassword: "StrongReset!123" },
					{ context: makeContext({ services, now: clock }) },
				),
			).rejects.toBeInstanceOf(ORPCError);
		}
		await expect(
			call(
				authRouter.resetPassword,
				{ email: userRow.email, code: otp2, newPassword: "StrongReset!123" },
				{ context: makeContext({ services, now: clock }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 6. 再次重发并成功重置，清理全部旧 session 且支持新密码登录
		nowMs += OTP_COOLDOWN_MS;
		await insertSessionForUser(userRow.id);
		await call(
			authRouter.requestPasswordReset,
			{ email: userRow.email },
			{ context: makeContext({ services, now: clock }) },
		);
		const otp3 = extractOtpFromMail(sentMails[2]);
		const resetRes = await call(
			authRouter.resetPassword,
			{ email: userRow.email, code: otp3, newPassword: "StrongReset!999" },
			{ context: makeContext({ services, now: clock }) },
		);
		expect(resetRes).toEqual({ ok: true });

		const sessionsAfter = await db
			.select()
			.from(session)
			.where(eq(session.userId, userRow.id));
		expect(sessionsAfter).toHaveLength(0);

		const loginHeaders = await loginHeadersFor(
			services,
			userRow.email,
			"StrongReset!999",
		);
		expect(loginHeaders.get("cookie")).toBeTruthy();
	});

	it("跨用途 OTP 隔离：password_reset 不作废 change_email 或 admin_invite，且不同用途不可串用", async () => {
		const { userRow, password } = await createUserFixture();
		const services = makeServices();
		const headers = await loginHeadersFor(services, userRow.email, password);
		await setSmtpConfig(true);

		const newEmail = `cross-${randomUUID().slice(0, 8)}@example.test`;
		const founder = await createUserFixture({ role: "founder" });
		const inviteEmail = `cross-invite-${randomUUID().slice(0, 8)}@example.test`;
		createdInviteEmails.add(inviteEmail);

		// 1. 发出 change_email OTP（目标 newEmail）与 admin_invite OTP（目标 inviteEmail）
		await call(
			authRouter.updateProfile,
			{ email: newEmail, currentPassword: password },
			{ context: makeContext({ services, userRow, headers }) },
		);
		const changeEmailOtp = extractOtpFromMail(sentMails[0]);

		await call(
			adminRouter.invite,
			{ email: inviteEmail, name: "Cross Invite" },
			{ context: makeContext({ services, userRow: founder.userRow }) },
		);
		const inviteOtp = extractOtpFromMail(sentMails[1]);

		// 2. 为同一用户 current email 与 newEmail 调用 requestPasswordReset
		await call(
			authRouter.requestPasswordReset,
			{ email: userRow.email },
			{ context: makeContext({ services }) },
		);
		await call(
			authRouter.requestPasswordReset,
			{ email: newEmail },
			{ context: makeContext({ services }) },
		);
		const resetOtp = extractOtpFromMail(sentMails[2]);

		// 3. 用途串用均失败（用 change_email OTP 重置密码 / 用 password_reset OTP 换绑邮箱）
		await expect(
			call(
				authRouter.resetPassword,
				{
					email: userRow.email,
					code: changeEmailOtp,
					newPassword: "CrossPass!123",
				},
				{ context: makeContext({ services }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		await expect(
			call(
				authRouter.verifyEmail,
				{ email: newEmail, code: resetOtp },
				{ context: makeContext({ services }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 4. 原本的 change_email 与 admin_invite OTP 依然有效
		await expect(
			call(
				authRouter.verifyEmail,
				{ email: newEmail, code: changeEmailOtp },
				{ context: makeContext({ services }) },
			),
		).resolves.toEqual({ ok: true });

		const accepted = await call(
			authRouter.acceptInvite,
			{
				email: inviteEmail,
				code: inviteOtp,
				username: `crossusr_${randomUUID().slice(0, 6)}`,
				password: "CrossInvitePass!123",
			},
			{ context: makeContext({ services }) },
		);
		createdUserIds.add(accepted.user.id);
		expect(accepted.user.email).toBe(inviteEmail);
	});

	it("admin.invite 与 acceptInvite：SMTP 邮件模式（24h TTL / 冷却 / 弱密码不烧码 / 5 次熔断 / 撤销）、未配置及发信失败回退临时密码", async () => {
		const founder = await createUserFixture({ role: "founder" });
		const services = makeServices();

		// 1. 未配置 SMTP -> 直接回退临时密码（无 link）
		await setSmtpConfig(false);
		const fallbackEmail1 = `nosmtp-${randomUUID().slice(0, 8)}@example.test`;
		createdInviteEmails.add(fallbackEmail1);
		const noSmtpRes = await call(
			adminRouter.invite,
			{ email: fallbackEmail1, name: "No SMTP Admin" },
			{ context: makeContext({ services, userRow: founder.userRow }) },
		);
		expect(noSmtpRes.mode).toBe("temporary_password");
		expect(
			"temporaryPassword" in noSmtpRes && noSmtpRes.temporaryPassword,
		).toBeTruthy();
		expect("link" in noSmtpRes).toBe(false);
		const [createdNoSmtpUser] = await db
			.select()
			.from(user)
			.where(eq(user.email, fallbackEmail1));
		expect(createdNoSmtpUser).toBeDefined();
		if (createdNoSmtpUser) createdUserIds.add(createdNoSmtpUser.id);

		// 2. 配置 SMTP -> 发送 24h 6 位 OTP 邮件
		await setSmtpConfig(true);
		let nowMs = Date.now();
		const clock = () => new Date(nowMs);
		const inviteEmail = `smtpinv-${randomUUID().slice(0, 8)}@example.test`;
		createdInviteEmails.add(inviteEmail);

		const mailRes1 = await call(
			adminRouter.invite,
			{ email: inviteEmail, name: "Mail Admin" },
			{
				context: makeContext({
					services,
					userRow: founder.userRow,
					now: clock,
				}),
			},
		);
		expect(mailRes1).toEqual({ inviteId: mailRes1.inviteId, mode: "email" });
		expect(sentMails).toHaveLength(1);
		assertNoSiteLinks(sentMails[0]);
		expect(sentMails[0]?.text).toContain("/invite");
		const inviteOtp1 = extractOtpFromMail(sentMails[0]);

		const [inviteRow1] = await db
			.select()
			.from(adminInvites)
			.where(eq(adminInvites.id, mailRes1.inviteId));
		if (!inviteRow1) throw new Error("missing inviteRow1");
		expect(inviteRow1.expiresAt.getTime() - nowMs).toBe(
			OTP_TTL_MS.admin_invite,
		);
		expect(inviteRow1.tokenHash).not.toContain(inviteOtp1);

		// 60s 冷却拒绝重复邀请
		nowMs += 20_000;
		await expect(
			call(
				adminRouter.invite,
				{ email: inviteEmail },
				{
					context: makeContext({
						services,
						userRow: founder.userRow,
						now: clock,
					}),
				},
			),
		).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });

		// 冷却后重发，旧邀请立即作废
		nowMs += OTP_COOLDOWN_MS;
		const mailRes2 = await call(
			adminRouter.invite,
			{ email: inviteEmail, name: "Mail Admin 2" },
			{
				context: makeContext({
					services,
					userRow: founder.userRow,
					now: clock,
				}),
			},
		);
		expect(mailRes2.mode).toBe("email");
		const [revokedRow1] = await db
			.select()
			.from(adminInvites)
			.where(eq(adminInvites.id, mailRes1.inviteId));
		expect(revokedRow1?.revokedAt).not.toBeNull();
		const inviteOtp2 = extractOtpFromMail(sentMails[1]);

		// 弱密码不烧码
		await expect(
			call(
				authRouter.acceptInvite,
				{
					email: inviteEmail,
					code: inviteOtp2,
					username: `weak_${randomUUID().slice(0, 6)}`,
					password: "123",
				},
				{ context: makeContext({ services, now: clock }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 超过 24h TTL 过期
		await expect(
			call(
				authRouter.acceptInvite,
				{
					email: inviteEmail,
					code: inviteOtp2,
					username: `exp_${randomUUID().slice(0, 6)}`,
					password: "ValidInvite!123",
				},
				{
					context: makeContext({
						services,
						now: () => new Date(nowMs + OTP_TTL_MS.admin_invite + 1000),
					}),
				},
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 5 次错误熔断
		const badInviteOtp = wrongCodeFor(inviteOtp2);
		for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
			await expect(
				call(
					authRouter.acceptInvite,
					{
						email: inviteEmail,
						code: badInviteOtp,
						username: `lock_${randomUUID().slice(0, 6)}`,
						password: "ValidInvite!123",
					},
					{ context: makeContext({ services, now: clock }) },
				),
			).rejects.toBeInstanceOf(ORPCError);
		}
		await expect(
			call(
				authRouter.acceptInvite,
				{
					email: inviteEmail,
					code: inviteOtp2,
					username: `lock_${randomUUID().slice(0, 6)}`,
					password: "ValidInvite!123",
				},
				{ context: makeContext({ services, now: clock }) },
			),
		).rejects.toBeInstanceOf(ORPCError);

		// 3. 再次邀请 -> mailer.send 抛出异常 -> 回退临时密码且不发生主键冲突，同时作废旧待处理邀请
		nowMs += OTP_COOLDOWN_MS;
		const mailRes3 = await call(
			adminRouter.invite,
			{ email: inviteEmail, name: "Mail Admin 3" },
			{
				context: makeContext({
					services,
					userRow: founder.userRow,
					now: clock,
				}),
			},
		);
		expect(mailRes3.mode).toBe("email");

		nowMs += OTP_COOLDOWN_MS;
		failNextDirectMail = true;
		const fallbackAfterFail = await call(
			adminRouter.invite,
			{ email: inviteEmail, name: "Fallback Admin" },
			{
				context: makeContext({
					services,
					userRow: founder.userRow,
					now: clock,
				}),
			},
		);
		expect(fallbackAfterFail.mode).toBe("temporary_password");
		expect(
			"temporaryPassword" in fallbackAfterFail &&
				fallbackAfterFail.temporaryPassword,
		).toBeTruthy();

		// 先前待处理邀请已被撤销
		const [priorInviteRow] = await db
			.select()
			.from(adminInvites)
			.where(eq(adminInvites.id, mailRes3.inviteId));
		expect(priorInviteRow?.revokedAt).not.toBeNull();

		const [fallbackUser] = await db
			.select()
			.from(user)
			.where(eq(user.email, inviteEmail));
		if (fallbackUser) createdUserIds.add(fallbackUser.id);

		// 4. admin.revokeInvite 撤销后不可再 acceptInvite
		const revokeEmail = `revokeinv-${randomUUID().slice(0, 8)}@example.test`;
		createdInviteEmails.add(revokeEmail);
		const revokeRes = await call(
			adminRouter.invite,
			{ email: revokeEmail },
			{ context: makeContext({ services, userRow: founder.userRow }) },
		);
		const revokeOtp = extractOtpFromMail(sentMails[sentMails.length - 1]);
		await call(
			adminRouter.revokeInvite,
			{ inviteId: revokeRes.inviteId },
			{ context: makeContext({ services, userRow: founder.userRow }) },
		);
		await expect(
			call(
				authRouter.acceptInvite,
				{
					email: revokeEmail,
					code: revokeOtp,
					username: `revoked_${randomUUID().slice(0, 6)}`,
					password: "ValidInvite!123",
				},
				{ context: makeContext({ services }) },
			),
		).rejects.toBeInstanceOf(ORPCError);
	});

	it("shares.create 与 shares.rotateToken 返回相对路径 /s/<token>（无站点前缀）", async () => {
		const { userRow } = await createUserFixture({ role: "founder" });
		const services = makeServices();

		const nodeId = `node_share_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
		await db.insert(driveNodes).values({
			id: nodeId,
			parentId: null,
			parentKey: "root",
			type: "file",
			name: `otp-share-test-${nodeId}.txt`,
			nameNormalized: `otp-share-test-${nodeId}.txt`,
			size: 12,
			mimeType: "text/plain",
			createdById: userRow.id,
		});
		createdNodeIds.add(nodeId);

		const created = await call(
			sharesRouter.create,
			{ nodeId, expiresIn: "7d" },
			{ context: makeContext({ services, userRow }) },
		);
		createdShareIds.add(created.share.id);
		expect(created.url).toBe(`/s/${created.token}`);
		expect(created.url).not.toMatch(/^https?:\/\//);

		const rotated = await call(
			sharesRouter.rotateToken,
			{ id: created.share.id },
			{ context: makeContext({ services, userRow }) },
		);
		expect(rotated.url).toBe(`/s/${rotated.token}`);
		expect(rotated.token).not.toBe(created.token);
	});
});
