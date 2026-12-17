import {
	and,
	type DriveNodeRow,
	desc,
	driveNodes,
	eq,
	isNull,
	type McpCredentialRow,
	mcpCredentials,
} from "@cloudstorage/db";
import { randomToken, sha256Hex } from "@cloudstorage/storage";
import { z } from "zod";
import { protectedProcedure } from "../index";
import { insertAudit, newId } from "../lib/audit";
import { badRequest, notFound } from "../lib/errors";
import { getFolder } from "../lib/nodes";
import { credentialStatus } from "../mcp/credentials";

function describeCredential(
	row: McpCredentialRow,
	root: DriveNodeRow | null,
	now: Date,
) {
	return {
		id: row.id,
		name: row.name,
		tokenPrefix: row.tokenPrefix,
		permission: row.permission,
		scopedToRoot: row.scopedToRoot,
		rootNodeId: row.rootNodeId,
		rootNodeName: root?.type === "folder" ? root.name : row.rootNodeName,
		createdAt: row.createdAt.toISOString(),
		expiresAt: row.expiresAt?.toISOString() ?? null,
		revokedAt: row.revokedAt?.toISOString() ?? null,
		lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
		status: credentialStatus(row, root, now),
	};
}

export const mcpRouter = {
	listCredentials: protectedProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.select({ credential: mcpCredentials, root: driveNodes })
			.from(mcpCredentials)
			.leftJoin(driveNodes, eq(driveNodes.id, mcpCredentials.rootNodeId))
			.where(eq(mcpCredentials.userId, context.user.id))
			.orderBy(desc(mcpCredentials.createdAt));
		const now = context.now();
		return {
			items: rows.map(({ credential, root }) =>
				describeCredential(credential, root, now),
			),
		};
	}),
	createCredential: protectedProcedure
		.input(
			z.strictObject({
				name: z.string().trim().min(1).max(100),
				permission: z.enum(["read", "readWrite"]),
				rootNodeId: z.string().min(1).nullish(),
				expiresAt: z.iso.datetime({ offset: true }).nullish(),
			}),
		)
		.handler(async ({ context, input }) => {
			const now = context.now();
			const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
			if (expiresAt && !(expiresAt > now))
				throw badRequest("有效期必须晚于当前时间");
			const root = await getFolder(context.db, input.rootNodeId);
			const id = newId("mcp");
			const token = `mcp_${randomToken(32)}`;
			const row: McpCredentialRow = {
				id,
				userId: context.user.id,
				name: input.name,
				permission: input.permission,
				tokenPrefix: token.slice(0, 12),
				tokenHash: sha256Hex(token),
				scopedToRoot: root !== null,
				rootNodeId: root?.id ?? null,
				rootNodeName: root?.name ?? null,
				expiresAt,
				createdAt: now,
				revokedAt: null,
				lastUsedAt: null,
			};
			await context.db.transaction(async (tx) => {
				await tx.insert(mcpCredentials).values(row);
				await insertAudit(tx, context, {
					action: "mcp.credential_create",
					resourceType: "mcp_credential",
					resourceId: id,
					metadata: {
						source: "mcp",
						credentialId: id,
						permission: input.permission,
					},
				});
			});
			return { credential: describeCredential(row, root, now), token };
		}),
	revokeCredential: protectedProcedure
		.input(z.object({ id: z.string().min(1) }))
		.handler(async ({ context, input: { id } }) => {
			await context.db.transaction(async (tx) => {
				const [revoked] = await tx
					.update(mcpCredentials)
					.set({ revokedAt: context.now() })
					.where(
						and(
							eq(mcpCredentials.id, id),
							eq(mcpCredentials.userId, context.user.id),
							isNull(mcpCredentials.revokedAt),
						),
					)
					.returning({ id: mcpCredentials.id });
				if (!revoked) throw notFound("MCP 凭据不存在或已撤销");
				await insertAudit(tx, context, {
					action: "mcp.credential_revoke",
					resourceType: "mcp_credential",
					resourceId: id,
					metadata: { source: "mcp", credentialId: id },
				});
			});
			return { ok: true as const };
		}),
};
