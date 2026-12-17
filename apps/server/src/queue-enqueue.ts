import type {
	EnqueueResult,
	QueueJobName,
	QueuePort,
} from "@cloudstorage/api/context";

export const MAIN_QUEUE_NAME = "cloudstorage";
export const AI_QUEUE_NAME = "cloudstorage-ai";

export const MAIN_QUEUE_DEFAULT_JOB_OPTIONS = {
	attempts: 3,
	backoff: { type: "exponential" as const, delay: 5000 },
	removeOnComplete: 200,
	removeOnFail: 500,
};

export const AI_QUEUE_DEFAULT_JOB_OPTIONS = {
	attempts: 3,
	backoff: { type: "exponential" as const, delay: 10_000 },
	removeOnComplete: 200,
	removeOnFail: 500,
};

export function isAiQueueJob(name: QueueJobName): boolean {
	return name.startsWith("ai.");
}

export function resolveQueueJobId(
	name: QueueJobName,
	payload: Record<string, unknown>,
	explicitJobId?: string,
): string | undefined {
	if (explicitJobId) return explicitJobId;
	if (!isAiQueueJob(name)) return undefined;
	const nodeId =
		typeof payload.nodeId === "string" ? payload.nodeId.trim() : "";
	if (!nodeId) return undefined;
	// BullMQ 禁止自定义 jobId 包含冒号，统一使用下划线拼接以实现按节点去重。
	return `${name.replace(/\./g, "_")}_${nodeId}`;
}

export function withTimeout<T>(
	promise: Promise<T>,
	milliseconds: number,
	label: string,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`${label}超时，请检查 Redis 是否可用`)),
			milliseconds,
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

type ExistingQueueJobLike = {
	getState(): Promise<string>;
	remove(): Promise<unknown>;
};

export type QueueClientForEnqueue = {
	waitUntilReady(): Promise<unknown>;
	getJobCounts?(): Promise<unknown>;
	getJob(jobId: string): Promise<ExistingQueueJobLike | undefined | null>;
	add(
		name: QueueJobName,
		payload: Record<string, unknown>,
		options: { jobId?: string; delay?: number },
	): Promise<unknown>;
};

export function shouldRemoveExistingJob(state: string): boolean {
	// jobId 规则保持不变：同 id 的已完成/失败 job 会触发 BullMQ 原生去重而不再执行，
	// 入队前只清理这两种终态；waiting/active/delayed 仍保持 BullMQ 原生去重语义。
	return state === "completed" || state === "failed";
}

export async function enqueueWithTerminalCleanup(
	queue: QueueClientForEnqueue,
	name: QueueJobName,
	payload: Record<string, unknown>,
	options?: { jobId?: string; delayMs?: number },
): Promise<EnqueueResult> {
	try {
		await withTimeout(
			Promise.resolve(queue.waitUntilReady()),
			5000,
			"队列连接",
		);
		const jobId = options?.jobId;
		if (jobId) {
			const existing = await withTimeout(queue.getJob(jobId), 5000, "任务入队");
			if (existing) {
				const state = await withTimeout(existing.getState(), 5000, "任务入队");
				if (
					isAiQueueJob(name) &&
					!shouldRemoveExistingJob(state) &&
					state !== "unknown"
				)
					return "existing";
				if (shouldRemoveExistingJob(state)) {
					await withTimeout(
						Promise.resolve(existing.remove()),
						5000,
						"任务入队",
					);
				}
			}
		}
		await withTimeout(
			Promise.resolve(
				queue.add(name, payload, {
					jobId,
					delay: options?.delayMs,
				}),
			),
			5000,
			"任务入队",
		);
		return undefined;
	} catch (error) {
		console.error("[queue] 入队失败", (error as Error).message);
		throw error;
	}
}

async function checkQueueHealth(
	queue: QueueClientForEnqueue,
): Promise<boolean> {
	try {
		await withTimeout(
			Promise.resolve(queue.waitUntilReady()),
			3000,
			"队列连接",
		);
		if (queue.getJobCounts) {
			await withTimeout(
				Promise.resolve(queue.getJobCounts()),
				3000,
				"队列状态查询",
			);
		}
		return true;
	} catch {
		return false;
	}
}

export function createRoutedQueuePort(queues: {
	mainQueue: QueueClientForEnqueue;
	aiQueue: QueueClientForEnqueue;
}): QueuePort {
	return {
		async enqueue(
			name: QueueJobName,
			payload: Record<string, unknown>,
			options?: { jobId?: string; delayMs?: number },
		): Promise<EnqueueResult> {
			const target = isAiQueueJob(name) ? queues.aiQueue : queues.mainQueue;
			const jobId = resolveQueueJobId(name, payload, options?.jobId);
			return enqueueWithTerminalCleanup(target, name, payload, {
				...options,
				jobId,
			});
		},
		async health(): Promise<boolean> {
			const [mainOk, aiOk] = await Promise.all([
				checkQueueHealth(queues.mainQueue),
				checkQueueHealth(queues.aiQueue),
			]);
			return mainOk && aiOk;
		},
	};
}
