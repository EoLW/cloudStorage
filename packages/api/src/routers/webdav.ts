import { and, eq, isNull, webdavCredentials } from "@cloudstorage/db";
import { hashPassword, randomToken } from "@cloudstorage/storage";
import { z } from "zod";

import { protectedProcedure } from "../index";
import { newId, writeAudit } from "../lib/audit";
import { notFound } from "../lib/errors";

export const webdavRouter = {
	listCredentials: protectedProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.select()
			.from(webdavCredentials)
			.where(
				and(
					eq(webdavCredentials.userId, context.user.id),
					isNull(webdavCredentials.revokedAt),
				),
			)
			.orderBy(webdavCredentials.createdAt);
		return {
			items: rows.map((row) => ({
				id: row.id,
				name: row.name,
				username: row.username,
				lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
				createdAt: row.createdAt.toISOString(),
				revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
			})),
		};
	}),

	createCredential: protectedProcedure
		.input(z.object({ name: z.string().trim().min(1).max(100) }))
		.handler(async ({ input, context }) => {
			const username = `dav_${randomToken(10)
				.toLowerCase()
				.replace(/[^a-z0-9]/g, "")
				.slice(0, 12)}`;
			const password = randomToken(18);
			const id = newId("dav");
			await context.db.insert(webdavCredentials).values({
				id,
				userId: context.user.id,
				name: input.name,
				username,
				passwordHash: await hashPassword(password),
				createdAt: new Date(),
			});
			await writeAudit(context, {
				action: "webdav.credential_create",
				resourceType: "webdav_credential",
				resourceId: id,
				metadata: { name: input.name, username },
			});
			return { credential: { id, name: input.name, username }, password };
		}),

	revokeCredential: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ input, context }) => {
			const rows = await context.db
				.select()
				.from(webdavCredentials)
				.where(eq(webdavCredentials.id, input.id))
				.limit(1);
			const credential = rows[0];
			if (!credential || credential.userId !== context.user.id) {
				throw notFound("WebDAV 凭据不存在");
			}
			await context.db
				.update(webdavCredentials)
				.set({ revokedAt: new Date() })
				.where(eq(webdavCredentials.id, credential.id));
			await writeAudit(context, {
				action: "webdav.credential_revoke",
				resourceType: "webdav_credential",
				resourceId: credential.id,
			});
			return { ok: true as const };
		}),
};
