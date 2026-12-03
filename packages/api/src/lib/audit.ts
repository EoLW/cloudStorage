import { auditLogs } from "@cloudstorage/db";

import type { Context } from "../context";

const SENSITIVE_KEY = /(password|secret|token|credential|key)$/i;

export function newId(prefix?: string): string {
	const value = crypto.randomUUID().replace(/-/g, "");
	return prefix ? `${prefix}_${value}` : value;
}

export function sanitizeMetadata(
	input: unknown,
	depth = 0,
): Record<string, unknown> | null {
	if (input === null || input === undefined) return null;
	if (typeof input !== "object" || Array.isArray(input) || depth > 4) {
		return { value: "[已省略]" };
	}
	const result: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
		if (SENSITIVE_KEY.test(key)) {
			result[key] = "[已隐藏]";
			continue;
		}
		if (value && typeof value === "object" && !Array.isArray(value)) {
			result[key] = sanitizeMetadata(value, depth + 1);
		} else {
			result[key] = value;
		}
	}
	return result;
}

export type AuditInput = {
	action: string;
	resourceType?: string | null;
	resourceId?: string | null;
	metadata?: Record<string, unknown> | null;
	actorId?: string | null;
	actorName?: string | null;
};

export async function writeAudit(
	context: Context,
	input: AuditInput,
): Promise<void> {
	try {
		await context.db.insert(auditLogs).values({
			id: newId("audit"),
			actorId: input.actorId ?? context.user?.id ?? null,
			actorName: input.actorName ?? context.user?.name ?? null,
			action: input.action,
			resourceType: input.resourceType ?? null,
			resourceId: input.resourceId ?? null,
			metadata: sanitizeMetadata(input.metadata),
			ip: context.ip,
			requestId: context.requestId,
		});
	} catch (error) {
		console.error("[audit] 写入审计日志失败", (error as Error).message);
	}
}
