import type { ArchiveTaskRow } from "@cloudstorage/db";
import { and, archiveTasks, eq, inArray } from "@cloudstorage/db";

import type { ArchiveTaskModuleDeps } from "./index";
import {
	ACTIVE_ARCHIVE_STATUSES,
	readArchiveTask,
	truncateTaskError,
} from "./state";

/**
 * 基础设施异常标记：数据库读写等底层故障需要向上抛给 BullMQ 重试，
 * 与任务内业务失败（记为 failed 并正常返回）区分。由模块自身数据库调用处打标。
 */
const INFRA_TAG: unique symbol = Symbol("archive.infrastructure");
type InfraTaggedError = Error & { [INFRA_TAG]?: true };

export function tagInfra(error: unknown): Error {
	const normalized = error instanceof Error ? error : new Error(String(error));
	(normalized as InfraTaggedError)[INFRA_TAG] = true;
	return normalized;
}

export function isInfraError(error: unknown): boolean {
	return (
		error instanceof Error && (error as InfraTaggedError)[INFRA_TAG] === true
	);
}

/**
 * FileSpace 的业务拒绝沿用控制面错误码；模块不依赖 oRPC，只按稳定 code 识别为业务失败。
 * 其余提交异常（数据库等）视为基础设施异常继续上抛。
 */
const CONTROL_PLANE_REJECTION_CODES = new Set([
	"BAD_REQUEST",
	"UNAUTHORIZED",
	"FORBIDDEN",
	"NOT_FOUND",
	"CONFLICT",
	"GONE",
	"TOO_MANY_REQUESTS",
]);

export function isControlPlaneRejection(error: unknown): error is Error {
	if (!(error instanceof Error)) return false;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" && CONTROL_PLANE_REJECTION_CODES.has(code);
}

/** 业务失败收尾：仅条件更新 queued/running 任务为 failed，未命中时重读返回当前行。 */
export async function markFailed(
	deps: Pick<ArchiveTaskModuleDeps, "db" | "now">,
	taskId: string,
	error: unknown,
): Promise<ArchiveTaskRow | null> {
	const at = deps.now();
	const rows = await deps.db
		.update(archiveTasks)
		.set({
			status: "failed",
			error: truncateTaskError(error),
			updatedAt: at,
			finishedAt: at,
		})
		.where(
			and(
				eq(archiveTasks.id, taskId),
				inArray(archiveTasks.status, [...ACTIVE_ARCHIVE_STATUSES]),
			),
		)
		.returning();
	if (rows[0]) return rows[0];
	// 条件未命中（被取消或已收尾）：绝不覆盖终态，重读返回当前行。
	return readArchiveTask(deps.db, taskId);
}
