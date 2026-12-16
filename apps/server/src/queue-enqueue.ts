import type { QueueJobName } from "@cloudstorage/api/context";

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
): Promise<void> {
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
	} catch (error) {
		console.error("[queue] 入队失败", (error as Error).message);
		throw error;
	}
}
