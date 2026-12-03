import { hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	adminInvites,
	and,
	emailVerificationTokens,
	eq,
	ne,
	or,
	passwordResetTokens,
	session,
	user,
} from "@cloudstorage/db";
import { randomToken, sha256Hex } from "@cloudstorage/storage";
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
			context.setCookie(
				"better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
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

			let emailVerificationRequired = false;

			if (input.name !== undefined) {
				await context.db
					.update(user)
					.set({ name: input.name, updatedAt: new Date() })
					.where(eq(user.id, context.user.id));
			}

			if (input.username !== undefined) {
				const normalized = input.username.toLowerCase();
				const existing = await context.db
					.select({ id: user.id })
					.from(user)
					.where(
						and(eq(user.username, normalized), ne(user.id, context.user.id)),
					)
					.limit(1);
				if (existing.length) throw badRequest("用户名已被使用");
				await context.db
					.update(user)
					.set({
						username: normalized,
						displayUsername: input.username,
						updatedAt: new Date(),
					})
					.where(eq(user.id, context.user.id));
			}

			if (input.email !== undefined) {
				const email = input.email.toLowerCase();
				if (email !== context.user.email) {
					if (!context.user.emailVerified) {
						throw badRequest("当前邮箱尚未验证，不能修改邮箱");
					}
					const existing = await context.db
						.select({ id: user.id })
						.from(user)
						.where(eq(user.email, email))
						.limit(1);
					if (existing.length) throw badRequest("邮箱已被使用");
					const token = randomToken(32);
					await context.db.insert(emailVerificationTokens).values({
						id: newId("evt"),
						userId: context.user.id,
						email,
						tokenHash: sha256Hex(token),
						purpose: "change_email",
						expiresAt: new Date(Date.now() + 30 * 60 * 1000),
					});
					const link = `${context.env.APP_URL}/verify-email?token=${encodeURIComponent(token)}&email=${encodeURIComponent(email)}`;
					await sendMail(context, {
						to: email,
						subject: "确认新的管理员邮箱",
						text: `请打开以下链接确认新邮箱（30 分钟内有效）：${link}`,
						html: `<p>请点击以下链接确认新的管理员邮箱，链接 30 分钟内有效：</p><p><a href="${link}">${link}</a></p>`,
					});
					emailVerificationRequired = true;
				}
			}

			await writeAudit(context, {
				action: "auth.update_profile",
				resourceType: "user",
				resourceId: context.user.id,
				metadata: {
					name: input.name,
					username: input.username,
					emailChanged: input.email !== undefined,
				},
			});
			return { ok: true as const, emailVerificationRequired };
		}),

	requestPasswordReset: publicProcedure
		.input(z.object({ email: z.string().trim().email("邮箱格式不正确") }))
		.handler(async ({ input, context }) => {
			const found = await findUserByEmail(context, input.email);
			if (found && found.emailVerified && !found.disabled) {
				const token = randomToken(32);
				await context.db.insert(passwordResetTokens).values({
					id: newId("prt"),
					userId: found.id,
					tokenHash: sha256Hex(token),
					expiresAt: new Date(Date.now() + 30 * 60 * 1000),
				});
				const link = `${context.env.APP_URL}/reset-password?token=${encodeURIComponent(token)}`;
				await sendMail(context, {
					to: found.email,
					subject: "重置私人云盘密码",
					text: `请打开以下链接重置密码，链接 30 分钟内有效且只能使用一次：${link}`,
					html: `<p>请点击以下链接重置密码，链接 30 分钟内有效且只能使用一次：</p><p><a href="${link}">${link}</a></p>`,
				});
			}
			return { ok: true as const };
		}),

	resetPassword: publicProcedure
		.input(
			z.object({ token: z.string().min(10), newPassword: newPasswordSchema }),
		)
		.handler(async ({ input, context }) => {
			const tokenHash = sha256Hex(input.token);
			const rows = await context.db
				.select()
				.from(passwordResetTokens)
				.where(eq(passwordResetTokens.tokenHash, tokenHash))
				.limit(1);
			const record = rows[0];
			if (
				!record ||
				record.usedAt ||
				record.expiresAt.getTime() <= Date.now()
			) {
				throw badRequest("重置链接无效或已过期");
			}
			const userRows = await context.db
				.select()
				.from(user)
				.where(eq(user.id, record.userId))
				.limit(1);
			const found = userRows[0];
			if (!found) throw notFound("管理员不存在");
			validatePasswordPolicy(input.newPassword, {
				username: found.username,
				email: found.email,
				name: found.name,
			});
			const passwordHash = await hashAuthPassword(input.newPassword);
			await context.db
				.update(account)
				.set({ password: passwordHash, updatedAt: new Date() })
				.where(
					and(
						eq(account.userId, found.id),
						eq(account.providerId, "credential"),
					),
				);
			await context.db
				.update(user)
				.set({ mustChangePassword: false, updatedAt: new Date() })
				.where(eq(user.id, found.id));
			await context.db.delete(session).where(eq(session.userId, found.id));
			await context.db
				.update(passwordResetTokens)
				.set({ usedAt: new Date() })
				.where(eq(passwordResetTokens.id, record.id));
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
		.input(z.object({ token: z.string().min(10) }))
		.handler(async ({ input, context }) => {
			const tokenHash = sha256Hex(input.token);
			const rows = await context.db
				.select()
				.from(emailVerificationTokens)
				.where(eq(emailVerificationTokens.tokenHash, tokenHash))
				.limit(1);
			const record = rows[0];
			if (
				!record ||
				record.usedAt ||
				record.expiresAt.getTime() <= Date.now()
			) {
				throw badRequest("验证链接无效或已过期");
			}
			const existing = await context.db
				.select({ id: user.id })
				.from(user)
				.where(eq(user.email, record.email))
				.limit(1);
			if (existing.length && existing[0]?.id !== record.userId) {
				throw badRequest("该邮箱已被其他管理员使用");
			}
			await context.db
				.update(user)
				.set({
					email: record.email,
					emailVerified: true,
					updatedAt: new Date(),
				})
				.where(eq(user.id, record.userId));
			await context.db
				.update(emailVerificationTokens)
				.set({ usedAt: new Date() })
				.where(eq(emailVerificationTokens.id, record.id));
			await context.db.delete(session).where(eq(session.userId, record.userId));
			await writeAudit(context, {
				action: "auth.verify_email",
				resourceType: "user",
				resourceId: record.userId,
			});
			return { ok: true as const };
		}),

	acceptInvite: publicProcedure
		.input(
			z.object({
				token: z.string().min(10),
				username: usernameSchema,
				password: newPasswordSchema,
				name: z.string().trim().min(1).max(100).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const tokenHash = sha256Hex(input.token);
			const rows = await context.db
				.select()
				.from(adminInvites)
				.where(eq(adminInvites.tokenHash, tokenHash))
				.limit(1);
			const invite = rows[0];
			if (
				!invite ||
				invite.acceptedAt ||
				invite.revokedAt ||
				invite.expiresAt.getTime() <= Date.now()
			) {
				throw badRequest("邀请链接无效或已过期");
			}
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
			const passwordHash = await hashAuthPassword(input.password);
			await context.db.transaction(async (tx) => {
				await tx.insert(user).values({
					id: userId,
					name: input.name ?? input.username,
					email: invite.email,
					emailVerified: true,
					username: input.username.toLowerCase(),
					displayUsername: input.username,
					role: "admin",
					mustChangePassword: true,
					disabled: false,
					createdAt: new Date(),
					updatedAt: new Date(),
				});
				await tx.insert(account).values({
					id: newId("acc"),
					accountId: userId,
					providerId: "credential",
					userId,
					password: passwordHash,
					createdAt: new Date(),
					updatedAt: new Date(),
				});
				await tx
					.update(adminInvites)
					.set({ acceptedAt: new Date() })
					.where(eq(adminInvites.id, invite.id));
			});

			const created = await context.db
				.select()
				.from(user)
				.where(eq(user.id, userId))
				.limit(1);
			await writeAudit(context, {
				action: "admin.invite_accept",
				actorId: userId,
				actorName: input.name ?? input.username,
				resourceType: "user",
				resourceId: userId,
			});
			const createdUser = created[0];
			if (!createdUser) throw notFound("管理员创建失败");
			return { user: toAdminUser(createdUser) };
		}),
};
