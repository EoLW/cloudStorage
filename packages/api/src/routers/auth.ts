import { hashAuthPassword, normalizeCookieSecure } from "@cloudstorage/auth";
import {
	account,
	and,
	emailVerificationTokens,
	eq,
	ne,
	or,
	passwordResetTokens,
	session,
	user,
} from "@cloudstorage/db";
import { z } from "zod";

import type { Context } from "../context";
import { publicProcedure, sessionProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import {
	badRequest,
	notFound,
	tooManyRequests,
	unauthorized,
} from "../lib/errors";
import {
	consumeOtpInTx,
	enforceOtpCooldown,
	generateNumericOtp,
	hashOtp,
	invalidatePendingOtps,
	normalizeOtpEmail,
	OTP_TTL_MS,
	otpCodeSchema,
	verifyOtpCandidate,
} from "../lib/otp";
import { validatePasswordPolicy } from "../lib/passwords";
import {
	checkLoginLocked,
	clearLoginFailures,
	recordLoginFailure,
} from "../lib/rate-limit";
import { toAdminUser } from "../lib/serialize";

const identifierSchema = z.string().trim().min(3, "登录标识过短").max(254);
const passwordSchema = z.string().min(1).max(256);
const newPasswordSchema = z.string().min(8, "密码至少需要 8 个字符").max(256);
const usernameSchema = z
	.string()
	.trim()
	.regex(
		/^[a-zA-Z0-9_.-]{3,32}$/,
		"用户名只能包含字母、数字、下划线、点和短横线，长度 3-32",
	);

function copySetCookies(context: Context, response: Response): void {
	const values =
		typeof response.headers.getSetCookie === "function"
			? response.headers.getSetCookie()
			: [response.headers.get("set-cookie") ?? ""].filter(Boolean);
	for (const value of values) {
		if (value) context.setCookie(value);
	}
}

async function findUserByIdentifier(context: Context, identifier: string) {
	const value = identifier.trim();
	const email = value.toLowerCase();
	const username = value.toLowerCase();
	const rows = await context.db
		.select()
		.from(user)
		.where(or(eq(user.email, email), eq(user.username, username)))
		.limit(1);
	return rows[0] ?? null;
}

async function findUserByEmail(context: Context, email: string) {
	const rows = await context.db
		.select()
		.from(user)
		.where(eq(user.email, email.trim().toLowerCase()))
		.limit(1);
	return rows[0] ?? null;
}

async function sendMail(
	context: Context,
	message: { to: string; subject: string; text: string; html: string },
): Promise<void> {
	try {
		await context.queue.enqueue("mail.send", message);
	} catch {
		try {
			await context.mailer.send(message);
		} catch (error) {
			console.error("[mail] 邮件发送失败", (error as Error).message);
		}
	}
}

async function verifyCurrentPassword(
	context: Context,
	password: string,
): Promise<boolean> {
	try {
		const response = (await context.auth.api.verifyPassword({
			body: { password },
			headers: context.requestHeaders,
			asResponse: true,
		})) as unknown as Response;
		return response.ok;
	} catch {
		return false;
	}
}

export const authRouter = {
	login: publicProcedure
		.input(z.object({ identifier: identifierSchema, password: passwordSchema }))
		.handler(async ({ input, context }) => {
			const limit = await checkLoginLocked(
				context.redis,
				input.identifier,
				context.ip,
			);
			if (limit.locked) {
				throw tooManyRequests(
					`登录尝试过于频繁，请在 ${Math.max(1, Math.ceil(limit.retryAfterSeconds / 60))} 分钟后重试`,
				);
			}

			const found = await findUserByIdentifier(context, input.identifier);
			if (!found || found.disabled) {
				await recordLoginFailure(context.redis, input.identifier, context.ip);
				await writeAudit(context, {
					action: "auth.login_failed",
					actorId: found?.id ?? null,
					actorName: found?.name ?? null,
					metadata: {
						identifier: input.identifier,
						reason: found ? "disabled" : "unknown",
					},
				});
				throw unauthorized("用户名或密码错误");
			}

			const isEmail = input.identifier.includes("@");
			let response: Response;
			try {
				const api = context.auth.api as unknown as Record<
					string,
					(options: Record<string, unknown>) => Promise<unknown>
				>;
				const method = isEmail ? api.signInEmail : api.signInUsername;
				if (!method) throw new Error("认证方法不可用");
				response = (await method({
					body: isEmail
						? { email: found.email, password: input.password, rememberMe: true }
						: {
								username: found.username ?? "",
								password: input.password,
								rememberMe: true,
							},
					headers: context.requestHeaders,
					asResponse: true,
				})) as Response;
			} catch {
				await recordLoginFailure(context.redis, input.identifier, context.ip);
				await writeAudit(context, {
					action: "auth.login_failed",
					actorId: found.id,
					actorName: found.name,
					metadata: { reason: "invalid_password" },
				});
				throw unauthorized("用户名或密码错误");
			}

			if (!response.ok) {
				await recordLoginFailure(context.redis, input.identifier, context.ip);
				await writeAudit(context, {
					action: "auth.login_failed",
					actorId: found.id,
					actorName: found.name,
					metadata: { reason: "invalid_password" },
				});
				throw unauthorized("用户名或密码错误");
			}

			copySetCookies(context, response);
			await clearLoginFailures(context.redis, input.identifier, context.ip);

			const freshRows = await context.db
				.select()
				.from(user)
				.where(eq(user.id, found.id))
				.limit(1);
			const fresh = freshRows[0] ?? found;
			if (fresh.disabled) throw unauthorized("该管理员账号已被停用");
			await writeAudit(context, {
				action: "auth.login",
				actorId: fresh.id,
				actorName: fresh.name,
				resourceType: "user",
				resourceId: fresh.id,
			});
			return {
				user: toAdminUser(fresh),
				mustChangePassword: Boolean(fresh.mustChangePassword),
			};
		}),

	logout: sessionProcedure.handler(async ({ context }) => {
		try {
			const response = (await context.auth.api.signOut({
				headers: context.requestHeaders,
				asResponse: true,
			})) as unknown as Response;
			copySetCookies(context, response);
		} catch {
			const mode = normalizeCookieSecure(context.env.COOKIE_SECURE);
			const secure = context.requestSecure ?? mode === "true";
			const cookieName =
				mode === "true"
					? "__Secure-better-auth.session_token"
					: "better-auth.session_token";
			context.setCookie(
				`${cookieName}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`,
			);
		}
		return { ok: true as const };
	}),

	session: publicProcedure.handler(({ context }) => {
		if (!context.session?.user || !context.user) return null;
		return {
			user: context.user,
			mustChangePassword: context.user.mustChangePassword,
		};
	}),

	changePassword: sessionProcedure
		.input(
			z.object({
				currentPassword: passwordSchema,
				newPassword: newPasswordSchema,
			}),
		)
		.handler(async ({ input, context }) => {
			validatePasswordPolicy(input.newPassword, {
				username: context.user.username,
				email: context.user.email,
				name: context.user.name,
			});
			let response: Response;
			try {
				response = (await context.auth.api.changePassword({
					body: {
						currentPassword: input.currentPassword,
						newPassword: input.newPassword,
						revokeOtherSessions: true,
					},
					headers: context.requestHeaders,
					asResponse: true,
				})) as unknown as Response;
			} catch {
				throw badRequest("当前密码不正确");
			}
			if (!response.ok) throw badRequest("当前密码不正确");
			copySetCookies(context, response);
			await context.db
				.update(user)
				.set({ mustChangePassword: false, updatedAt: new Date() })
				.where(eq(user.id, context.user.id));
			await writeAudit(context, {
				action: "auth.change_password",
				resourceType: "user",
				resourceId: context.user.id,
			});
			return { ok: true as const };
		}),

	updateProfile: sessionProcedure
		.input(
			z.object({
				name: z.string().trim().min(1).max(100).optional(),
				username: usernameSchema.optional(),
				email: z.string().trim().email("邮箱格式不正确").optional(),
				currentPassword: z.string().max(256).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const changingIdentity = Boolean(input.username || input.email);
			if (changingIdentity && !input.currentPassword) {
				throw badRequest("修改用户名或邮箱需要提供当前密码");
			}
			if (changingIdentity && input.currentPassword) {
				const ok = await verifyCurrentPassword(context, input.currentPassword);
				if (!ok) throw badRequest("当前密码不正确");
			}

			const now = context.now();
			const normalizedUsername =
				input.username !== undefined ? input.username.toLowerCase() : undefined;
			if (normalizedUsername !== undefined) {
				const existing = await context.db
					.select({ id: user.id })
					.from(user)
					.where(
						and(
							eq(user.username, normalizedUsername),
							ne(user.id, context.user.id),
						),
					)
					.limit(1);
				if (existing.length) throw badRequest("用户名已被使用");
			}

			const targetEmail =
				input.email !== undefined ? normalizeOtpEmail(input.email) : undefined;
			const isChangingEmail = Boolean(
				targetEmail && targetEmail !== normalizeOtpEmail(context.user.email),
			);

			if (isChangingEmail && targetEmail) {
				if (!context.user.emailVerified) {
					throw badRequest("当前邮箱尚未验证，不能修改邮箱");
				}
				const existing = await context.db
					.select({ id: user.id })
					.from(user)
					.where(eq(user.email, targetEmail))
					.limit(1);
				if (existing.length) throw badRequest("邮箱已被使用");
				await enforceOtpCooldown(context.db, {
					purpose: "change_email",
					email: targetEmail,
					now,
				});
			}

			let emailOtpCode: string | null = null;

			await context.db.transaction(async (tx) => {
				if (input.name !== undefined) {
					await tx
						.update(user)
						.set({ name: input.name, updatedAt: now })
						.where(eq(user.id, context.user.id));
				}

				if (input.username !== undefined && normalizedUsername !== undefined) {
					await tx
						.update(user)
						.set({
							username: normalizedUsername,
							displayUsername: input.username,
							updatedAt: now,
						})
						.where(eq(user.id, context.user.id));
				}

				if (isChangingEmail && targetEmail) {
					await invalidatePendingOtps(tx, {
						purpose: "change_email",
						email: targetEmail,
						now,
					});
					const recordId = newId("evt");
					const code = generateNumericOtp();
					const tokenHash = hashOtp({
						secret: context.env.BETTER_AUTH_SECRET,
						purpose: "change_email",
						email: targetEmail,
						recordId,
						code,
					});
					await tx.insert(emailVerificationTokens).values({
						id: recordId,
						userId: context.user.id,
						email: targetEmail,
						tokenHash,
						purpose: "change_email",
						expiresAt: new Date(now.getTime() + OTP_TTL_MS.change_email),
						createdAt: now,
					});
					emailOtpCode = code;
				}
			});

			if (isChangingEmail && targetEmail && emailOtpCode) {
				await sendMail(context, {
					to: targetEmail,
					subject: "确认新的管理员邮箱",
					text: `你正在修改管理员邮箱，6 位数字验证码为 ${emailOtpCode} ，10 分钟内有效，请勿泄露给他人。`,
					html: `<p>你正在修改管理员邮箱，请使用以下 6 位数字验证码完成验证（10 分钟内有效）：</p><p><strong style="font-size:24px;letter-spacing:4px;">${emailOtpCode}</strong></p>`,
				});
			}

			await writeAudit(context, {
				action: "auth.update_profile",
				resourceType: "user",
				resourceId: context.user.id,
				metadata: {
					name: input.name,
					username: input.username,
					emailChanged: isChangingEmail,
				},
			});
			return {
				ok: true as const,
				emailVerificationRequired: isChangingEmail,
			};
		}),

	requestPasswordReset: publicProcedure
		.input(z.object({ email: z.string().trim().email("邮箱格式不正确") }))
		.handler(async ({ input, context }) => {
			const normalizedEmail = normalizeOtpEmail(input.email);
			const found = await findUserByEmail(context, normalizedEmail);
			if (!found?.emailVerified || found.disabled) {
				return { ok: true as const };
			}

			const now = context.now();
			await enforceOtpCooldown(context.db, {
				purpose: "password_reset",
				email: normalizedEmail,
				now,
			});

			const recordId = newId("prt");
			const code = generateNumericOtp();
			const tokenHash = hashOtp({
				secret: context.env.BETTER_AUTH_SECRET,
				purpose: "password_reset",
				email: normalizedEmail,
				recordId,
				code,
			});

			await context.db.transaction(async (tx) => {
				await invalidatePendingOtps(tx, {
					purpose: "password_reset",
					email: normalizedEmail,
					now,
				});
				await tx.insert(passwordResetTokens).values({
					id: recordId,
					userId: found.id,
					email: normalizedEmail,
					tokenHash,
					expiresAt: new Date(now.getTime() + OTP_TTL_MS.password_reset),
					createdAt: now,
				});
			});

			await sendMail(context, {
				to: found.email,
				subject: "重置私人云盘密码",
				text: `你正在重置私人云盘密码，6 位数字验证码为 ${code} ，10 分钟内有效且只能使用一次。`,
				html: `<p>你正在重置私人云盘密码，请使用以下 6 位数字验证码完成重置（10 分钟内有效且只能使用一次）：</p><p><strong style="font-size:24px;letter-spacing:4px;">${code}</strong></p>`,
			});
			return { ok: true as const };
		}),

	resetPassword: publicProcedure
		.input(
			z.object({
				email: z.string().trim().email("邮箱格式不正确"),
				code: otpCodeSchema,
				newPassword: newPasswordSchema,
			}),
		)
		.handler(async ({ input, context }) => {
			const now = context.now();
			const email = normalizeOtpEmail(input.email);
			const record = await verifyOtpCandidate(context.db, {
				secret: context.env.BETTER_AUTH_SECRET,
				purpose: "password_reset",
				email,
				code: input.code,
				now,
			});

			const userRows = await context.db
				.select()
				.from(user)
				.where(eq(user.id, record.userId))
				.limit(1);
			const found = userRows[0];
			if (!found) throw notFound("管理员不存在");
			if (found.disabled) throw badRequest("该管理员账号已被停用");

			validatePasswordPolicy(input.newPassword, {
				username: found.username,
				email: found.email,
				name: found.name,
			});
			const passwordHash = await hashAuthPassword(input.newPassword);

			await context.db.transaction(async (tx) => {
				await consumeOtpInTx(tx, {
					purpose: "password_reset",
					recordId: record.id,
					now,
				});
				await tx
					.update(account)
					.set({ password: passwordHash, updatedAt: now })
					.where(
						and(
							eq(account.userId, found.id),
							eq(account.providerId, "credential"),
						),
					);
				await tx
					.update(user)
					.set({ mustChangePassword: false, updatedAt: now })
					.where(eq(user.id, found.id));
				await tx.delete(session).where(eq(session.userId, found.id));
			});

			await writeAudit(context, {
				action: "auth.password_reset",
				actorId: found.id,
				actorName: found.name,
				resourceType: "user",
				resourceId: found.id,
			});
			return { ok: true as const };
		}),

	verifyEmail: publicProcedure
		.input(
			z.object({
				email: z.string().trim().email("邮箱格式不正确"),
				code: otpCodeSchema,
			}),
		)
		.handler(async ({ input, context }) => {
			const now = context.now();
			const email = normalizeOtpEmail(input.email);
			const record = await verifyOtpCandidate(context.db, {
				secret: context.env.BETTER_AUTH_SECRET,
				purpose: "change_email",
				email,
				code: input.code,
				now,
			});

			const targetUsers = await context.db
				.select()
				.from(user)
				.where(eq(user.id, record.userId))
				.limit(1);
			const targetUser = targetUsers[0];
			if (!targetUser) throw notFound("管理员不存在");

			const existing = await context.db
				.select({ id: user.id })
				.from(user)
				.where(eq(user.email, email))
				.limit(1);
			if (existing.length && existing[0]?.id !== record.userId) {
				throw badRequest("该邮箱已被其他管理员使用");
			}

			await context.db.transaction(async (tx) => {
				await consumeOtpInTx(tx, {
					purpose: "change_email",
					recordId: record.id,
					now,
				});
				await tx
					.update(user)
					.set({
						email,
						emailVerified: true,
						updatedAt: now,
					})
					.where(eq(user.id, record.userId));
				await tx.delete(session).where(eq(session.userId, record.userId));
			});

			await writeAudit(context, {
				action: "auth.verify_email",
				actorId: record.userId,
				actorName: targetUser.name,
				resourceType: "user",
				resourceId: record.userId,
			});
			return { ok: true as const };
		}),

	acceptInvite: publicProcedure
		.input(
			z.object({
				email: z.string().trim().email("邮箱格式不正确"),
				code: otpCodeSchema,
				username: usernameSchema,
				password: newPasswordSchema,
				name: z.string().trim().min(1).max(100).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const now = context.now();
			const email = normalizeOtpEmail(input.email);
			const invite = await verifyOtpCandidate(context.db, {
				secret: context.env.BETTER_AUTH_SECRET,
				purpose: "admin_invite",
				email,
				code: input.code,
				now,
			});

			validatePasswordPolicy(input.password, {
				username: input.username,
				email: invite.email,
				name: input.name,
			});
			const existing = await context.db
				.select({ id: user.id })
				.from(user)
				.where(
					or(
						eq(user.email, invite.email),
						eq(user.username, input.username.toLowerCase()),
					),
				)
				.limit(1);
			if (existing.length) throw badRequest("邮箱或用户名已被使用");

			const userId = newId("usr");
			const displayName = input.name?.trim() || invite.name || input.username;
			const passwordHash = await hashAuthPassword(input.password);
			await context.db.transaction(async (tx) => {
				await consumeOtpInTx(tx, {
					purpose: "admin_invite",
					recordId: invite.id,
					now,
				});
				await tx.insert(user).values({
					id: userId,
					name: displayName,
					email: invite.email,
					emailVerified: true,
					username: input.username.toLowerCase(),
					displayUsername: input.username,
					role: "admin",
					mustChangePassword: true,
					disabled: false,
					createdAt: now,
					updatedAt: now,
				});
				await tx.insert(account).values({
					id: newId("acc"),
					accountId: userId,
					providerId: "credential",
					userId,
					password: passwordHash,
					createdAt: now,
					updatedAt: now,
				});
			});

			const created = await context.db
				.select()
				.from(user)
				.where(eq(user.id, userId))
				.limit(1);
			await writeAudit(context, {
				action: "admin.invite_accept",
				actorId: userId,
				actorName: displayName,
				resourceType: "user",
				resourceId: userId,
			});
			const createdUser = created[0];
			if (!createdUser) throw notFound("管理员创建失败");
			return { user: toAdminUser(createdUser) };
		}),
};
