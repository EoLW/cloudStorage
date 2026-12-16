import {
	isControlPlaneRejection,
	isInfraError,
	tagInfra,
} from "@cloudstorage/api/archives/failure";
import {
	ACTIVE_ARCHIVE_STATUSES,
	isActiveArchiveStatus,
} from "@cloudstorage/api/archives/state";
import { truncateTaskError } from "@cloudstorage/api/lib/task-errors";
import {
	isObjectError,
	OBJECT_ERROR_CODES,
	ObjectError,
} from "@cloudstorage/api/objects";
import {
	ACTIVE_SYNC_STATUSES,
	computeSyncCounts,
	computeSyncProgress,
	isActiveSyncStatus,
	syncJobId,
} from "@cloudstorage/api/sync/state";
import type { Database } from "@cloudstorage/db";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
	enqueueWithTerminalCleanup,
	type QueueClientForEnqueue,
	shouldRemoveExistingJob,
} from "../src/queue-enqueue";

const CONTROL_PLANE_REJECTION_CODES = [
	"BAD_REQUEST",
	"UNAUTHORIZED",
	"FORBIDDEN",
	"NOT_FOUND",
	"CONFLICT",
	"GONE",
	"TOO_MANY_REQUESTS",
] as const;

const JOB_STATES = [
	"completed",
	"failed",
	"waiting",
	"active",
	"delayed",
	"prioritized",
	"waiting-children",
	"paused",
] as const;

function createStatusDb(statuses: readonly string[]): Pick<Database, "select"> {
	return {
		select: () => ({
			from: () => ({
				where: async () => statuses.map((status) => ({ status })),
			}),
		}),
	} as unknown as Pick<Database, "select">;
}

describe("任务不变量属性", () => {
	it("同步任务 jobId 恒为 sync_<taskId>，与时间戳无关且可重复", () => {
		fc.assert(
			fc.property(fc.string({ minLength: 1, maxLength: 80 }), (taskId) => {
				expect(syncJobId(taskId)).toBe(`sync_${taskId}`);
				expect(syncJobId(taskId)).toBe(syncJobId(taskId));
			}),
			{ numRuns: 100 },
		);
	});

	it("仅 completed/failed 既有 job 会在同 id 重新入队前被清理，其余状态保留原生去重", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.oneof(fc.constantFrom(...JOB_STATES), fc.string({ maxLength: 30 })),
				fc.option(fc.string({ minLength: 1, maxLength: 40 }), {
					nil: undefined,
				}),
				fc.boolean(),
				async (state, jobId, hasExistingJob) => {
					const expectedRemove =
						jobId !== undefined &&
						hasExistingJob &&
						(state === "completed" || state === "failed");
					expect(shouldRemoveExistingJob(state)).toBe(
						state === "completed" || state === "failed",
					);

					const calls: string[] = [];
					const added: {
						name: string;
						payload: Record<string, unknown>;
						options: { jobId?: string; delay?: number };
					}[] = [];
					const queue: QueueClientForEnqueue = {
						async waitUntilReady() {
							calls.push("waitUntilReady");
						},
						async getJob(requestedJobId) {
							calls.push(`getJob:${requestedJobId}`);
							if (!hasExistingJob) return undefined;
							return {
								async getState() {
									calls.push("getState");
									return state;
								},
								async remove() {
									calls.push("remove");
								},
							};
						},
						async add(name, payload, options) {
							calls.push("add");
							added.push({ name, payload, options });
						},
					};

					await enqueueWithTerminalCleanup(
						queue,
						"sync.run",
						{ taskId: "task-1" },
						{ jobId, delayMs: 250 },
					);

					expect(calls[0]).toBe("waitUntilReady");
					expect(calls.includes("getJob:undefined")).toBe(false);
					if (jobId === undefined) {
						expect(calls.some((call) => call.startsWith("getJob:"))).toBe(
							false,
						);
					} else {
						expect(calls).toContain(`getJob:${jobId}`);
					}
					expect(calls.filter((call) => call === "remove")).toHaveLength(
						expectedRemove ? 1 : 0,
					);
					if (expectedRemove) {
						expect(calls.indexOf("remove")).toBeLessThan(calls.indexOf("add"));
					}
					expect(added).toEqual([
						{
							name: "sync.run",
							payload: { taskId: "task-1" },
							options: { jobId, delay: 250 },
						},
					]);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("同步进度始终落在 0..99 且随已完成/失败/冲突计数单调不减", () => {
		fc.assert(
			fc.property(
				fc.nat({ max: 1000 }),
				fc.nat({ max: 1000 }),
				fc.nat({ max: 1000 }),
				fc.nat({ max: 1000 }),
				(completed, failed, conflicts, total) => {
					const progress = computeSyncProgress(
						{ completed, failed, conflicts },
						total,
					);
					expect(progress).toBeGreaterThanOrEqual(0);
					expect(progress).toBeLessThanOrEqual(99);
					const increased = computeSyncProgress(
						{ completed: completed + 1, failed, conflicts },
						total,
					);
					expect(increased).toBeGreaterThanOrEqual(progress);
				},
			),
			{ numRuns: 200 },
		);
	});

	it("同步聚合计数每次从条目状态重算，不依赖旧计数", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.oneof(
						fc.constantFrom(
							"copied",
							"failed",
							"conflict",
							"pending",
							"skipped",
						),
						fc.string({ maxLength: 12 }),
					),
					{ maxLength: 25 },
				),
				fc.nat({ max: 1000 }),
				async (statuses, total) => {
					const counts = await computeSyncCounts(
						createStatusDb(statuses),
						"task-1",
						total,
					);
					const expectedCompleted = statuses.filter(
						(status) => status === "copied",
					).length;
					const expectedFailed = statuses.filter(
						(status) => status === "failed",
					).length;
					const expectedConflicts = statuses.filter(
						(status) => status === "conflict",
					).length;
					expect(counts.completed).toBe(expectedCompleted);
					expect(counts.failed).toBe(expectedFailed);
					expect(counts.conflicts).toBe(expectedConflicts);
					expect(counts.progress).toBe(
						computeSyncProgress(
							{
								completed: expectedCompleted,
								failed: expectedFailed,
								conflicts: expectedConflicts,
							},
							total,
						),
					);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("活动任务状态判定与状态集合一致，不把终态当活动态", () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 20 }), (status) => {
				expect(isActiveArchiveStatus(status)).toBe(
					(ACTIVE_ARCHIVE_STATUSES as readonly string[]).includes(status),
				);
				expect(isActiveSyncStatus(status)).toBe(
					(ACTIVE_SYNC_STATUSES as readonly string[]).includes(status),
				);
			}),
			{ numRuns: 100 },
		);
	});

	it("ObjectError 是唯一被识别为对象模块业务错误的错误类型", () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...OBJECT_ERROR_CODES),
				fc.string({ maxLength: 80 }),
				(code, message) => {
					const objectError = new ObjectError(code, message);
					expect(isObjectError(objectError)).toBe(true);
					expect(objectError.code).toBe(code);
					expect(objectError.message).toBe(message);
					expect(isObjectError(new Error(message))).toBe(false);
					expect(isObjectError({ code, message })).toBe(false);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("基础设施标记只作用于显式打标的错误对象", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.string({ maxLength: 40 }).map((message) => new Error(message)),
					fc.string({ maxLength: 40 }),
					fc.integer(),
					fc.boolean(),
					fc.constant(null),
					fc.constant(undefined),
				),
				(input) => {
					expect(isInfraError(input)).toBe(false);
					const tagged = tagInfra(input);
					expect(tagged).toBeInstanceOf(Error);
					expect(isInfraError(tagged)).toBe(true);
					expect(isInfraError(new Error("plain"))).toBe(false);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("仅控制面业务错误码被识别为业务拒绝，其他错误与普通异常不算", () => {
		fc.assert(
			fc.property(
				fc.oneof(
					fc.constantFrom(...CONTROL_PLANE_REJECTION_CODES),
					fc.string({ maxLength: 30 }),
				),
				fc.string({ maxLength: 30 }),
				fc.boolean(),
				(code, message, isErrorInstance) => {
					const error = isErrorInstance
						? Object.assign(new Error(message), { code })
						: { code, message };
					const expected =
						isErrorInstance &&
						(CONTROL_PLANE_REJECTION_CODES as readonly string[]).includes(code);
					expect(isControlPlaneRejection(error)).toBe(expected);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("任务错误文案统一截断到 500 字以内", () => {
		fc.assert(
			fc.property(fc.string({ maxLength: 1200 }), (message) => {
				const error = new Error(message);
				const truncated = truncateTaskError(error);
				expect(truncated.length).toBeLessThanOrEqual(500);
				expect(truncated).toBe(message.slice(0, 500));
			}),
			{ numRuns: 100 },
		);
	});
});
