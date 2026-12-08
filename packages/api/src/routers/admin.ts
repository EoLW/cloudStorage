import { hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	adminInvites,
	and,
	eq,
	ne,
	or,
	session,
	user,
	webdavCredentials,
} from "@cloudstorage/db";
import { randomToken, sha256Hex } from "@cloudstorage/storage";
import { z } from "zod";

import type { Context } from "../context";
import { founderProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import { badRequest, conflict, notFound } from "../lib/errors";
import {
	enforceOtpCooldown,
	generateNumericOtp,
	hashOtp,
	invalidatePendingOtps,
	normalizeOtpEmail,
	OTP_TTL_MS,
} from "../lib/otp";
import { toAdminUser } from "../lib/serialize";
import { getSmtpSettings, resolveSmtpPassword } from "../lib/settings";

async function verifyPassword(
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

async function generateUsername(
	context: Context,
	email: string,
): Promise<string> {
	const base =
		email
			.split("@")[0]
			?.toLowerCase()
			.replace(/[^a-z0-9_.-]/g, "")
			.slice(0, 20) || "admin";
	const trimmed = base.length >= 3 ? base : `${base}admin`.slice(0, 8);
	for (let index = 0; index < 50; index += 1) {
		const candidate =
			index === 0
				? trimmed
				: `${trimmed.slice(0, 24)}${String(index).padStart(2, "0")}`.slice(
						0,
						32,
					);
		const existing = await context.db
			.select({ id: user.id })
			.from(user)
			.where(eq(user.username, candidate))
			.limit(1);
		if (!existing.length) return candidate;
	}
	return `admin_${randomToken(8)
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "")
		.slice(0, 10)}`;
}

export const adminRouter = {
	list: founderProcedure.handler(async ({ context }) => {
		const rows = await context.db.select().from(user).orderBy(user.createdAt);
		return { items: rows.map(toAdminUser) };
	}),

	invite: founderProcedure
		.input(
			z.object({
				email: z.string().trim().email("邮箱格式不正确"),
				name: z.string().trim().max(100).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const email = normalizeOtpEmail(input.email);
			const existing = await context.db
				.select({ id: user.id })
				.from(user)
				.where(eq(user.email, email))
				.limit(1);
			if (existing.length) throw conflict("该邮箱已存在管理员");

			const smtp = await getSmtpSettings(context.db);
			const smtpReady = Boolean(smtp?.host && smtp.fromEmail);
			const now = context.now();

			if (smtpReady && smtp) {
				await enforceOtpCooldown(context.db, {
					purpose: "admin_invite",
					email,
					now,
				});
				const inviteId = newId("invite");
				const code = generateNumericOtp();
				const tokenHash = hashOtp({
					secret: context.env.BETTER_AUTH_SECRET,
					purpose: "admin_invite",
					email,
					recordId: inviteId,
					code,
				});
				const expiresAt = new Date(now.getTime() + OTP_TTL_MS.admin_invite);

				try {
					await context.mailer.send(
						{
							to: email,
							subject: "邀请你加入私人云盘管理",
							text: `你被邀请成为私人云盘管理员，请前往 /invite 页面使用当前邮箱和 6 位数字验证码 ${code} 完成账号激活，验证码 24 小时内有效。`,
							html: `<p>你被邀请成为私人云盘管理员，请前往 <code>/invite</code> 页面使用当前邮箱和以下 6 位数字验证码完成账号激活（24 小时内有效）：</p><p><strong style="font-size:24px;letter-spacing:4px;">${code}</strong></p>`,
						},
						{
							host: smtp.host,
							port: smtp.port,
							secure: smtp.secure,
							user: smtp.user,
							password: resolveSmtpPassword(
								smtp,
								context.env.STORAGE_ENCRYPTION_KEY,
							),
							fromEmail: smtp.fromEmail,
							fromName: smtp.fromName,
						},
					);
				} catch {
					// 邮件失败时回退到临时密码。
					return issueTemporaryAdmin(context, input, newId("invite"));
				}

				await context.db.transaction(async (tx) => {
					await invalidatePendingOtps(tx, {
						purpose: "admin_invite",
						email,
						now,
					});
					await tx.insert(adminInvites).values({
						id: inviteId,
						email,
						name: input.name?.trim() || null,
						tokenHash,
						expiresAt,
						createdById: context.user.id,
						createdAt: now,
					});
				});

				await writeAudit(context, {
					action: "admin.invite",
					resourceType: "invite",
					resourceId: inviteId,
					metadata: { email, mode: "email" },
				});
				return { inviteId, mode: "email" as const };
			}

			return issueTemporaryAdmin(context, input, newId("invite"));
		}),

	revokeInvite: founderProcedure
		.input(z.object({ inviteId: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(adminInvites)
				.where(eq(adminInvites.id, input.inviteId))
				.limit(1);
			if (!rows[0]) throw notFound("邀请不存在");
			await context.db
				.update(adminInvites)
				.set({ revokedAt: new Date() })
				.where(eq(adminInvites.id, input.inviteId));
			await writeAudit(context, {
				action: "admin.revoke_invite",
				resourceType: "invite",
				resourceId: input.inviteId,
			});
			return { ok: true as const };
		}),

	listInvites: founderProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.select()
			.from(adminInvites)
			.orderBy(adminInvites.createdAt);
		return {
			items: rows.map((row) => ({
				id: row.id,
				email: row.email,
				createdAt: row.createdAt.toISOString(),
				expiresAt: row.expiresAt.toISOString(),
				acceptedAt: row.acceptedAt ? row.acceptedAt.toISOString() : null,
				revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
			})),
		};
	}),

	delete: founderProcedure
		.input(z.object({ userId: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			if (input.userId === context.user.id)
				throw badRequest("不能删除自己，请先转移创始人身份");
			const rows = await context.db
				.select()
				.from(user)
				.where(eq(user.id, input.userId))
				.limit(1);
			const target = rows[0];
			if (!target) throw notFound("管理员不存在");
			if (target.role === "founder") throw badRequest("不能删除创始人管理员");
			await context.db.delete(session).where(eq(session.userId, target.id));
			await context.db
				.delete(webdavCredentials)
				.where(eq(webdavCredentials.userId, target.id));
			await context.db.delete(user).where(eq(user.id, target.id));
			await writeAudit(context, {
				action: "admin.delete",
				resourceType: "user",
				resourceId: target.id,
				metadata: { username: target.username, email: target.email },
			});
			return { ok: true as const };
		}),

	transferFounder: founderProcedure
		.input(
			z.object({
				userId: z.string().min(1),
				password: z.string().min(1).max(256),
				confirm: z.literal(true),
			}),
		)
		.handler(async ({ input, context }) => {
			if (!(await verifyPassword(context, input.password))) {
				throw badRequest("当前密码不正确");
			}
			if (input.userId === context.user.id)
				throw badRequest("你已经是创始人管理员");
			const rows = await context.db
				.select()
				.from(user)
				.where(eq(user.id, input.userId))
				.limit(1);
			const target = rows[0];
			if (!target) throw notFound("管理员不存在");
			if (target.disabled) throw badRequest("目标管理员已被停用");
			await context.db.transaction(async (tx) => {
				await tx
					.update(user)
					.set({ role: "admin", updatedAt: new Date() })
					.where(eq(user.id, context.user.id));
				await tx
					.update(user)
					.set({ role: "founder", updatedAt: new Date() })
					.where(eq(user.id, target.id));
			});
			await context.db
				.delete(session)
				.where(
					or(
						eq(session.userId, context.user.id),
						eq(session.userId, target.id),
					),
				);
			await writeAudit(context, {
				action: "admin.transfer_founder",
				resourceType: "user",
				resourceId: target.id,
				metadata: {
					previousFounderId: context.user.id,
					newFounderId: target.id,
				},
			});
			return { ok: true as const };
		}),
};

async function issueTemporaryAdmin(
	context: Context,
	input: { email: string; name?: string },
	inviteId: string,
) {
	const email = normalizeOtpEmail(input.email);
	const temporaryPassword = randomToken(12);
	const username = await generateUsername(context, email);
	const userId = newId("usr");
	const passwordHash = await hashAuthPassword(temporaryPassword);
	const now = context.now();
	await context.db.transaction(async (tx) => {
		await invalidatePendingOtps(tx, {
			purpose: "admin_invite",
			email,
			now,
		});
		await tx.insert(user).values({
			id: userId,
			name: input.name?.trim() || username,
			email,
			emailVerified: true,
			username,
			displayUsername: username,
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
		await tx.insert(adminInvites).values({
			id: inviteId,
			email,
			name: input.name?.trim() || null,
			tokenHash: sha256Hex(`temporary:${inviteId}`),
			acceptedAt: now,
			expiresAt: now,
			createdById: context.user?.id ?? null,
			createdAt: now,
		});
	});
	await writeAudit(context, {
		action: "admin.invite",
		resourceType: "user",
		resourceId: userId,
		metadata: { email, mode: "temporary_password", username },
	});
	return {
		inviteId,
		mode: "temporary_password" as const,
		temporaryPassword,
	};
}

export { and, ne };
