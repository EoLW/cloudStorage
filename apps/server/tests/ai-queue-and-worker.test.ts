import { describe, expect, it } from "vitest";

import {
	AI_QUEUE_DEFAULT_JOB_OPTIONS,
	AI_QUEUE_NAME,
	createRoutedQueuePort,
	isAiQueueJob,
	MAIN_QUEUE_NAME,
	type QueueClientForEnqueue,
	resolveQueueJobId,
} from "../src/queue-enqueue";
import {
	AI_WORKER_CONCURRENCY,
	MAIN_WORKER_CONCURRENCY,
	shutdownWorkers,
} from "../src/worker";

interface RecordedJob {
	name: string;
	payload: Record<string, unknown>;
	options: { jobId?: string; delay?: number };
}

class FakeBullQueue implements QueueClientForEnqueue {
	readonly added: RecordedJob[] = [];
	readonly removedIds: string[] = [];
	private readonly jobs = new Map<string, { state: string }>();
	healthy = true;

	seedJob(jobId: string, state: string): void {
		this.jobs.set(jobId, { state });
	}

	async waitUntilReady(): Promise<void> {
		if (!this.healthy) throw new Error("queue unavailable");
	}

	async getJobCounts(): Promise<Record<string, number>> {
		if (!this.healthy) throw new Error("queue counts unavailable");
		return { waiting: this.added.length };
	}

	async getJob(jobId: string) {
		const entry = this.jobs.get(jobId);
		if (!entry) return null;
		return {
			getState: async () => entry.state,
			remove: async () => {
				this.removedIds.push(jobId);
				this.jobs.delete(jobId);
			},
		};
	}

	async add(
		name: string,
		payload: Record<string, unknown>,
		options: { jobId?: string; delay?: number },
	): Promise<void> {
		if (options.jobId && this.jobs.has(options.jobId)) {
			// BullMQ 原生去重：同 jobId 且非终态时不重复加入
			return;
		}
		if (options.jobId) {
			this.jobs.set(options.jobId, { state: "waiting" });
		}
		this.added.push({ name, payload, options });
	}
}

describe("AI 独立队列路由、去重与双 Worker 停机", () => {
	it("队列名、退避策略与并发度契合 ADR-0019", () => {
		expect(MAIN_QUEUE_NAME).toBe("cloudstorage");
		expect(AI_QUEUE_NAME).toBe("cloudstorage-ai");
		expect(AI_QUEUE_DEFAULT_JOB_OPTIONS.backoff).toEqual({
			type: "exponential",
			delay: 10_000,
		});
		expect(MAIN_WORKER_CONCURRENCY).toBe(4);
		expect(AI_WORKER_CONCURRENCY).toBe(1);
	});

	it("按 ai.* 前缀透明路由至 cloudstorage-ai，非 AI 任务保持路由至主队列", async () => {
		const mainQueue = new FakeBullQueue();
		const aiQueue = new FakeBullQueue();
		const port = createRoutedQueuePort({ mainQueue, aiQueue });

		expect(isAiQueueJob("ai.index")).toBe(true);
		expect(isAiQueueJob("ai.reindex")).toBe(true);
		expect(isAiQueueJob("mail.send")).toBe(false);
		expect(isAiQueueJob("thumbnail.generate")).toBe(false);

		await port.enqueue("ai.index", { nodeId: "node_a1" });
		await port.enqueue("ai.reindex", { nodeId: "node_a2" });
		await port.enqueue("mail.send", { to: "admin@example.com" });
		await port.enqueue("thumbnail.generate", { nodeId: "node_t1" });
		await port.enqueue("archive.zip", { taskId: "arc_1" });
		await port.enqueue("sync.run", { taskId: "sync_1" });

		expect(aiQueue.added.map((j) => j.name)).toEqual([
			"ai.index",
			"ai.reindex",
		]);
		expect(mainQueue.added.map((j) => j.name)).toEqual([
			"mail.send",
			"thumbnail.generate",
			"archive.zip",
			"sync.run",
		]);
	});

	it.each(["failed", "completed"])(
		"ai.* 任务按 nodeId 去重，%s 后可重建",
		async (state) => {
			const mainQueue = new FakeBullQueue();
			const aiQueue = new FakeBullQueue();
			const port = createRoutedQueuePort({ mainQueue, aiQueue });

			const derivedId = resolveQueueJobId("ai.index", { nodeId: "node_dup_1" });
			expect(derivedId).toBe("ai_index_node_dup_1");
			expect(derivedId).not.toContain(":");

			// 首次入队
			expect(
				await port.enqueue("ai.index", { nodeId: "node_dup_1" }),
			).toBeUndefined();
			expect(aiQueue.added).toHaveLength(1);
			expect(aiQueue.added[0]?.options.jobId).toBe("ai_index_node_dup_1");

			// 仍在 waiting 时重复入队：保持原生去重，不删除在途任务，不堆积重复任务
			expect(await port.enqueue("ai.index", { nodeId: "node_dup_1" })).toBe(
				"existing",
			);
			expect(aiQueue.removedIds).toEqual([]);
			expect(aiQueue.added).toHaveLength(1);

			// 终态（failed / completed）后再次入队：自动清理旧终态任务并重新入队
			aiQueue.seedJob("ai_index_node_dup_1", state);
			expect(
				await port.enqueue("ai.index", { nodeId: "node_dup_1" }),
			).toBeUndefined();
			expect(aiQueue.removedIds).toEqual(["ai_index_node_dup_1"]);
			expect(aiQueue.added).toHaveLength(2);

			// 显式传入 jobId 时优先生效
			await port.enqueue(
				"ai.index",
				{ nodeId: "node_dup_1" },
				{ jobId: "custom_ai_job_1" },
			);
			expect(aiQueue.added[2]?.options.jobId).toBe("custom_ai_job_1");
		},
	);

	it("健康检查同时校验主队列与 AI 队列", async () => {
		const mainQueue = new FakeBullQueue();
		const aiQueue = new FakeBullQueue();
		const port = createRoutedQueuePort({ mainQueue, aiQueue });

		expect(await port.health()).toBe(true);

		aiQueue.healthy = false;
		expect(await port.health()).toBe(false);

		aiQueue.healthy = true;
		mainQueue.healthy = false;
		expect(await port.health()).toBe(false);
	});

	it("双 Worker 优雅停机：等待主队列与 AI 队列均关闭后再释放 DB/Redis 连接，且防重入", async () => {
		const events: string[] = [];
		let resolveMain!: () => void;
		let resolveAi!: () => void;

		const mainWorker = {
			close: () => {
				events.push("main:close:start");
				return new Promise<void>((resolve) => {
					resolveMain = () => {
						events.push("main:close:end");
						resolve();
					};
				});
			},
		};
		const aiWorker = {
			close: () => {
				events.push("ai:close:start");
				return new Promise<void>((resolve) => {
					resolveAi = () => {
						events.push("ai:close:end");
						resolve();
					};
				});
			},
		};
		const closeServices = async () => {
			events.push("services:close");
		};

		const shutdown = shutdownWorkers({
			mainWorker,
			aiWorker,
			closeServices,
		});

		const firstCall = shutdown();
		const secondCall = shutdown();

		expect(events).toEqual(["main:close:start", "ai:close:start"]);

		resolveMain();
		await Promise.resolve();
		expect(events).not.toContain("services:close");

		resolveAi();
		await Promise.all([firstCall, secondCall]);

		expect(events).toEqual([
			"main:close:start",
			"ai:close:start",
			"main:close:end",
			"ai:close:end",
			"services:close",
		]);
	});
});
