import { access } from "node:fs/promises";

import { eq, sql, storageConnections } from "@cloudstorage/db";
import { z } from "zod";

import { founderProcedure, protectedProcedure } from "../index";
import { writeAudit } from "../lib/audit";
import { badRequest } from "../lib/errors";
import { isWriteBlocked } from "../lib/objects";
import {
	getAuditRetentionDays,
	getQuotaSettings,
	getSmtpSettings,
	resolveSmtpPassword,
	saveAuditRetentionDays,
	saveQuotaSettings,
	saveSmtpSettings,
} from "../lib/settings";

export const settingsRouter = {
	get: protectedProcedure.handler(async ({ context }) => {
		const smtp = await getSmtpSettings(context.db);
		const quota = await getQuotaSettings(context.db);
		const auditRetentionDays = await getAuditRetentionDays(context.db);
		return {
			smtp: {
				host: smtp?.host ?? "",
				port: smtp?.port ?? 587,
				secure: smtp?.secure ?? false,
				user: smtp?.user ?? "",
				fromEmail: smtp?.fromEmail ?? "",
				fromName: smtp?.fromName ?? "",
				configured: Boolean(smtp?.host && smtp?.fromEmail),
			},
			quota,
			auditRetentionDays,
			syncReadOnly: await isWriteBlocked(context.db),
		};
	}),

	updateSmtp: founderProcedure
		.input(
			z.object({
				host: z.string().trim().min(1).max(255),
				port: z.number().int().min(1).max(65535),
				secure: z.boolean(),
				user: z.string().trim().max(255),
				password: z.string().max(500).optional(),
				fromEmail: z.string().trim().email("发件邮箱格式不正确"),
				fromName: z.string().trim().max(100),
			}),
		)
		.handler(async ({ input, context }) => {
			await saveSmtpSettings(context.db, {
				...input,
				encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
			});
			await writeAudit(context, {
				action: "smtp.update",
				resourceType: "settings",
				resourceId: "smtp",
				metadata: {
					host: input.host,
					port: input.port,
					fromEmail: input.fromEmail,
				},
			});
			return { ok: true as const };
		}),

	testSmtp: founderProcedure
		.input(z.object({ to: z.string().trim().email().optional() }))
		.handler(async ({ input, context }) => {
			const smtp = await getSmtpSettings(context.db);
			if (!smtp?.host || !smtp.fromEmail) {
				return { ok: false, message: "尚未配置 SMTP，请先保存邮件服务器设置" };
			}
			const config = {
				host: smtp.host,
				port: smtp.port,
				secure: smtp.secure,
				user: smtp.user,
				password: resolveSmtpPassword(smtp, context.env.STORAGE_ENCRYPTION_KEY),
				fromEmail: smtp.fromEmail,
				fromName: smtp.fromName,
			};
			try {
				const verified = await context.mailer.verify(config);
				if (!verified.ok) return { ok: false, message: verified.message };
				await context.mailer.send(
					{
						to: input.to ?? (smtp.user || smtp.fromEmail),
						subject: "私人云盘 SMTP 测试邮件",
						text: "如果你收到这封邮件，说明 SMTP 配置可用。",
						html: "<p>如果你收到这封邮件，说明 SMTP 配置可用。</p>",
					},
					config,
				);
				return { ok: true, message: "测试邮件已发送" };
			} catch (error) {
				const message = (error as Error).message ?? "";
				const reason = /auth|credential|login|535/i.test(message)
					? "认证失败，请检查用户名和授权码"
					: /timeout|connect|ECONN|ENOTFOUND/i.test(message)
						? "无法连接邮件服务器，请检查主机和端口"
						: "邮件发送失败";
				return { ok: false, message: reason };
			}
		}),

	updateQuota: founderProcedure
		.input(
			z.object({
				systemQuotaBytes: z.number().int().min(0).nullable().optional(),
				maxFileSizeBytes: z.number().int().min(0).nullable().optional(),
				maxConcurrentUploads: z.number().int().min(1).max(64).optional(),
				maxConcurrentChunks: z.number().int().min(1).max(64).optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			await saveQuotaSettings(context.db, input);
			await writeAudit(context, {
				action: "settings.update_quota",
				resourceType: "settings",
				resourceId: "quota",
				metadata: input,
			});
			return { ok: true as const };
		}),

	updateAuditRetention: founderProcedure
		.input(z.object({ days: z.number().int().min(1).max(3650) }))
		.handler(async ({ input, context }) => {
			await saveAuditRetentionDays(context.db, input.days);
			await writeAudit(context, {
				action: "settings.update_audit_retention",
				resourceType: "settings",
				resourceId: "auditRetentionDays",
				metadata: { days: input.days },
			});
			return { ok: true as const };
		}),

	health: protectedProcedure.handler(async ({ context }) => {
		let database = false;
		try {
			await context.db.execute(sql`select 1`);
			database = true;
		} catch {
			database = false;
		}
		const redis = context.redis
			? await context.redis.ping().catch(() => false)
			: false;
		const queue = await context.queue.health().catch(() => false);
		let storage = false;
		try {
			const rows = await context.db
				.select()
				.from(storageConnections)
				.where(eq(storageConnections.isDefault, true))
				.limit(1);
			const connection = rows[0];
			if (connection) {
				if (connection.type === "local") {
					await access(context.storage.rootDir);
					storage = true;
				} else {
					storage = Boolean(connection.endpoint && connection.bucket);
				}
			}
		} catch {
			storage = false;
		}
		return { web: true, database, redis, storage, queue };
	}),
};

export { badRequest };
