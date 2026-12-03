import {
	and,
	auditLogs,
	count,
	desc,
	eq,
	gte,
	lt,
	lte,
	type SQL,
} from "@cloudstorage/db";
import { z } from "zod";

import { founderProcedure } from "../index";
import { toAuditLogInfo } from "../lib/serialize";

const filtersSchema = z.object({
	actorId: z.string().optional(),
	action: z.string().optional(),
	resourceType: z.string().optional(),
	from: z.string().optional(),
	to: z.string().optional(),
});

function buildFilters(input: z.infer<typeof filtersSchema>): SQL[] {
	const conditions: SQL[] = [];
	if (input.actorId) conditions.push(eq(auditLogs.actorId, input.actorId));
	if (input.action) conditions.push(eq(auditLogs.action, input.action));
	if (input.resourceType)
		conditions.push(eq(auditLogs.resourceType, input.resourceType));
	if (input.from && !Number.isNaN(Date.parse(input.from))) {
		conditions.push(gte(auditLogs.createdAt, new Date(input.from)));
	}
	if (input.to && !Number.isNaN(Date.parse(input.to))) {
		conditions.push(lte(auditLogs.createdAt, new Date(input.to)));
	}
	return conditions;
}

function csvEscape(value: unknown): string {
	const text = value === null || value === undefined ? "" : String(value);
	return `"${text.replace(/"/g, '""')}"`;
}

export const auditRouter = {
	list: founderProcedure
		.input(
			filtersSchema.extend({
				limit: z.number().int().min(1).max(500).optional(),
				cursor: z.string().optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			const conditions = buildFilters(input);
			if (input.cursor) {
				const cursorRows = await context.db
					.select({ createdAt: auditLogs.createdAt })
					.from(auditLogs)
					.where(eq(auditLogs.id, input.cursor))
					.limit(1);
				if (cursorRows[0])
					conditions.push(lt(auditLogs.createdAt, cursorRows[0].createdAt));
			}
			const limit = input.limit ?? 100;
			const where = conditions.length ? and(...conditions) : undefined;
			const rows = await context.db
				.select()
				.from(auditLogs)
				.where(where)
				.orderBy(desc(auditLogs.createdAt))
				.limit(limit + 1);
			const hasMore = rows.length > limit;
			const items = rows.slice(0, limit);
			const totalRows = await context.db
				.select({ value: count() })
				.from(auditLogs)
				.where(where);
			return {
				items: items.map(toAuditLogInfo),
				total: Number(totalRows[0]?.value ?? items.length),
				nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null,
			};
		}),

	actions: founderProcedure.handler(async ({ context }) => {
		const rows = await context.db
			.selectDistinct({ action: auditLogs.action })
			.from(auditLogs)
			.orderBy(auditLogs.action);
		return { items: rows.map((row) => row.action) };
	}),

	exportCsv: founderProcedure
		.input(filtersSchema)
		.handler(async ({ input, context }) => {
			const conditions = buildFilters(input);
			const rows = await context.db
				.select()
				.from(auditLogs)
				.where(conditions.length ? and(...conditions) : undefined)
				.orderBy(desc(auditLogs.createdAt))
				.limit(10_000);
			const header = [
				"id",
				"actorId",
				"actorName",
				"action",
				"resourceType",
				"resourceId",
				"ip",
				"createdAt",
				"metadata",
			].join(",");
			const lines = rows.map((row) =>
				[
					row.id,
					row.actorId,
					row.actorName,
					row.action,
					row.resourceType,
					row.resourceId,
					row.ip,
					row.createdAt.toISOString(),
					row.metadata ? JSON.stringify(row.metadata) : "",
				]
					.map(csvEscape)
					.join(","),
			);
			return { csv: `\uFEFF${[header, ...lines].join("\r\n")}` };
		}),
};
