import { describe, expect, it, vi } from "vitest";

import type { UploadTask } from "../src/lib/api-types";
import type { FsFileHandle } from "../src/lib/fs-access";
import {
	type UploadApiPort,
	UploadController,
	type UploadControllerEvent,
	type UploadHandleStore,
	type UploadLeaseStore,
} from "../src/lib/upload-controller";

function createTask(overrides: Partial<UploadTask> = {}): UploadTask {
	return {
		id: "task-1",
		name: "demo.bin",
		relativePath: "demo.bin",
		size: 10,
		uploadedBytes: 0,
		status: "queued",
		error: null,
		mimeType: "application/octet-stream",
		mode: "local",
		chunkSize: 4,
		connectionId: "conn-1",
		connectionType: "local",
		parentId: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

function createTestFile(content: string, name = "demo.bin"): File {
	return new File([content], name, { type: "application/octet-stream" });
}

function createMockHandle(file: File): FsFileHandle {
	return {
		kind: "file",
		name: file.name,
		getFile: vi.fn(async () => file),
		isSameEntry: vi.fn(async () => false),
		createWritable: vi.fn(),
		queryPermission: vi.fn(async () => "granted" as PermissionState),
		requestPermission: vi.fn(async () => "granted" as PermissionState),
	} as unknown as FsFileHandle;
}

function createMemoryHandleStore(
	initial: Record<string, FsFileHandle> = {},
	permissionResult = true,
): UploadHandleStore & { map: Map<string, FsFileHandle> } {
	const map = new Map<string, FsFileHandle>(Object.entries(initial));
	return {
		map,
		save: vi.fn(async (taskId, handle) => {
			map.set(taskId, handle);
		}),
		load: vi.fn(async (taskId) => map.get(taskId) ?? null),
		remove: vi.fn(async (taskId) => {
			map.delete(taskId);
		}),
		ensureReadPermission: vi.fn(async () => permissionResult),
	};
}

function createMemoryLeaseStore(): UploadLeaseStore & {
	map: Map<string, string>;
} {
	const map = new Map<string, string>();
	return {
		map,
		get: vi.fn((taskId) => map.get(taskId) ?? null),
		set: vi.fn((taskId, leaseId) => {
			if (leaseId) {
				map.set(taskId, leaseId);
			} else {
				map.delete(taskId);
			}
		}),
	};
}

function createMockApi(overrides?: {
	uploads?: Partial<UploadApiPort["uploads"]>;
	files?: Partial<UploadApiPort["files"]>;
	settings?: Partial<UploadApiPort["settings"]>;
}): UploadApiPort {
	let seq = 0;
	return {
		uploads: {
			list: vi.fn(async () => ({ items: [] })),
			get: vi.fn(async (input: { id: string }) => ({
				task: createTask({ id: input.id, status: "uploading" }),
			})),
			create: vi.fn(async (input) => {
				seq += 1;
				return {
					skipped: false,
					task: createTask({
						id: `task-${seq}`,
						name: input.name,
						relativePath: input.relativePath ?? input.name,
						size: input.size,
						parentId: input.parentId,
					}),
				};
			}),
			lease: vi.fn(async (input) => {
				if (input.action === "acquire") {
					return {
						held: true,
						leaseId: `lease-${input.id}`,
						uploadedBytes: 0,
					};
				}
				return { held: true, leaseId: input.leaseId ?? `lease-${input.id}` };
			}),
			pause: vi.fn(async () => ({ ok: true })),
			resume: vi.fn(async () => ({ ok: true })),
			cancel: vi.fn(async () => ({ ok: true })),
			complete: vi.fn(async (input) => ({
				node: { name: `completed-${input.id}` },
			})),
			presign: vi.fn(async (input: { id: string; partNumbers: number[] }) => ({
				parts: input.partNumbers.map((partNumber: number) => ({
					partNumber,
					url: `https://s3.example.test/${input.id}/part-${partNumber}`,
				})),
			})),
			completeCloud: vi.fn(async (input) => ({
				node: { name: `cloud-${input.id}` },
			})),
			...overrides?.uploads,
		},
		files: {
			createFolder: vi.fn(async (input) => ({
				node: { id: `folder-${input.name}` },
			})),
			list: vi.fn(async () => ({ items: [] })),
			...overrides?.files,
		},
		settings: {
			get: vi.fn(async () => ({ quota: { maxConcurrentUploads: 2 } })),
			...overrides?.settings,
		},
	};
}

async function waitFor(
	predicate: () => boolean,
	timeoutMs = 2_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error("waitFor 超时");
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function chunkOk(uploadedBytes: number, completed: boolean): Response {
	return new Response(JSON.stringify({ uploadedBytes, completed }), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});
}

function chunkError(code: string, message: string, status: number): Response {
	return new Response(JSON.stringify({ error: code, message }), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

describe("UploadController", () => {
	it("完成本地分片上传完整链路：进度更新、分片重试、触发完成事件并释放租约", async () => {
		const file = createTestFile("0123456789", "local.bin");
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "local-1",
						name: "local.bin",
						size: file.size,
						chunkSize: 4,
						mode: "local",
					}),
				})),
				complete: vi.fn(async () => ({ node: { name: "local.bin" } })),
			},
		});

		const progressHistory: number[] = [];
		const events: UploadControllerEvent[] = [];
		const chunkOffsets: number[] = [];
		let failSecondChunkOnce = true;

		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				chunkOffsets.push(offset);
				if (offset === 4 && failSecondChunkOnce) {
					failSecondChunkOnce = false;
					return new Response("temporary error", { status: 502 });
				}
				const body = init?.body as Blob;
				const nextOffset = offset + body.size;
				return new Response(
					JSON.stringify({
						uploadedBytes: nextOffset,
						completed: nextOffset >= file.size,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		) as unknown as typeof globalThis.fetch;

		const handleStore = createMemoryHandleStore();
		const leaseStore = createMemoryLeaseStore();
		const controller = new UploadController({
			api,
			fetch: fetchMock,
			handleStore,
			leaseStore,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
			onEvent: (event) => events.push(event),
		});

		controller.subscribe(() => {
			const item = controller.getSnapshot().items[0];
			if (item) {
				progressHistory.push(item.uploadedBytes);
			}
		});

		await controller.enqueueSelection(
			{ files: [{ file, path: "local.bin" }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);

		const snapshot = controller.getSnapshot();
		expect(snapshot.items[0]).toMatchObject({
			id: "local-1",
			status: "completed",
			uploadedBytes: 10,
			speed: 0,
			error: null,
		});
		expect(snapshot.overall.completed).toBe(1);
		expect(snapshot.overall.progress).toBe(100);
		// 分片 0、4（失败一次后重试）、8
		expect(chunkOffsets).toEqual([0, 4, 4, 8]);
		expect(progressHistory).toContain(4);
		expect(progressHistory).toContain(8);
		expect(progressHistory).toContain(10);
		expect(api.uploads.complete).toHaveBeenCalledWith({
			id: "local-1",
			leaseId: "lease-local-1",
		});
		expect(api.uploads.lease).toHaveBeenCalledWith(
			expect.objectContaining({ id: "local-1", action: "acquire" }),
		);
		expect(api.uploads.lease).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "local-1",
				action: "release",
				leaseId: "lease-local-1",
			}),
		);
		expect(events).toContainEqual({ type: "enqueued", count: 1 });
		expect(events).toContainEqual({
			type: "completed",
			taskId: "local-1",
			name: "local.bin",
		});
		expect(handleStore.remove).toHaveBeenCalledWith("local-1");
		expect(leaseStore.get("local-1")).toBeNull();
		controller.dispose();
	});

	it("完成云端预签名分片直传链路且多实例之间完全隔离（无模块级全局状态）", async () => {
		const fileA = createTestFile("ABCDEFGH", "cloud-a.bin");
		const fileB = createTestFile("12345678", "cloud-b.bin");

		const createCloudController = (
			etagPrefix: string,
			file: File,
			events: UploadControllerEvent[],
		) => {
			const completeCloud = vi.fn(async () => ({
				node: { name: file.name },
			}));
			const api = createMockApi({
				uploads: {
					create: vi.fn(async () => ({
						skipped: false,
						task: createTask({
							// 故意使用相同的 taskId，验证两个控制器实例的 cloudParts 不会串扰
							id: "shared-cloud-id",
							name: file.name,
							size: file.size,
							chunkSize: 4,
							mode: "cloud",
						}),
					})),
					completeCloud,
				},
			});
			const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
				const partMatch = String(input).match(/part-(\d+)$/);
				const partNo = partMatch?.[1] ?? "1";
				return new Response(null, {
					status: 200,
					headers: { ETag: `"${etagPrefix}-etag-${partNo}"` },
				});
			}) as unknown as typeof globalThis.fetch;

			const controller = new UploadController({
				api,
				fetch: fetchMock,
				serverBaseUrl: "http://localhost:3000",
				pumpDelayMs: 0,
				onEvent: (event) => events.push(event),
			});
			return { controller, api, completeCloud, fetchMock };
		};

		const eventsA: UploadControllerEvent[] = [];
		const eventsB: UploadControllerEvent[] = [];
		const a = createCloudController("A", fileA, eventsA);
		const b = createCloudController("B", fileB, eventsB);

		await Promise.all([
			a.controller.enqueueSelection(
				{ files: [{ file: fileA, path: fileA.name }], folders: [] },
				{ parentId: null, conflict: "keepBoth" },
			),
			b.controller.enqueueSelection(
				{ files: [{ file: fileB, path: fileB.name }], folders: [] },
				{ parentId: null, conflict: "keepBoth" },
			),
		]);

		await waitFor(
			() =>
				a.controller.getSnapshot().items[0]?.status === "completed" &&
				b.controller.getSnapshot().items[0]?.status === "completed",
		);

		expect(a.completeCloud).toHaveBeenCalledWith({
			id: "shared-cloud-id",
			leaseId: "lease-shared-cloud-id",
			parts: [
				{ partNumber: 1, etag: "A-etag-1" },
				{ partNumber: 2, etag: "A-etag-2" },
			],
		});
		expect(b.completeCloud).toHaveBeenCalledWith({
			id: "shared-cloud-id",
			leaseId: "lease-shared-cloud-id",
			parts: [
				{ partNumber: 1, etag: "B-etag-1" },
				{ partNumber: 2, etag: "B-etag-2" },
			],
		});
		expect(eventsA).toContainEqual({
			type: "completed",
			taskId: "shared-cloud-id",
			name: "cloud-a.bin",
		});
		expect(eventsB).toContainEqual({
			type: "completed",
			taskId: "shared-cloud-id",
			name: "cloud-b.bin",
		});

		a.controller.dispose();
		b.controller.dispose();
	});

	it("支持暂停 / 继续 / 取消状态迁移并正确清理资源", async () => {
		const file = createTestFile("0123456789AB", "pausable.bin");
		let uploadedOnServer = 0;
		let pauseFirstChunk = true;
		let resolveChunkGate: () => void = () => {};
		let chunkStarted!: () => void;
		const chunkStartedPromise = new Promise<void>((resolve) => {
			chunkStarted = resolve;
		});

		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "pause-1",
						name: "pausable.bin",
						size: file.size,
						chunkSize: 4,
					}),
				})),
				lease: vi.fn(async (input) => {
					if (input.action === "acquire") {
						return {
							held: true,
							leaseId: "lease-pause",
							uploadedBytes: uploadedOnServer,
						};
					}
					return { held: true, leaseId: input.leaseId };
				}),
			},
		});

		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				const body = init?.body as Blob;

				if (offset === 4 && pauseFirstChunk) {
					pauseFirstChunk = false;
					chunkStarted();
					await new Promise<void>((resolve, reject) => {
						resolveChunkGate = resolve;
						init?.signal?.addEventListener("abort", () => {
							reject(new DOMException("aborted", "AbortError"));
						});
					});
				}

				uploadedOnServer = offset + body.size;
				return new Response(
					JSON.stringify({
						uploadedBytes: uploadedOnServer,
						completed: uploadedOnServer >= file.size,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		) as unknown as typeof globalThis.fetch;

		const handleStore = createMemoryHandleStore();
		const controller = new UploadController({
			api,
			fetch: fetchMock,
			handleStore,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
		});

		await controller.enqueueSelection(
			{ files: [{ file, path: "pausable.bin" }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await chunkStartedPromise;
		await controller.pause("pause-1");

		expect(controller.getSnapshot().items[0]?.status).toBe("paused");
		expect(api.uploads.pause).toHaveBeenCalledWith({ id: "pause-1" });

		// 继续上传直到完成
		await controller.resume("pause-1");
		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);
		expect(api.uploads.resume).toHaveBeenCalledWith({ id: "pause-1" });
		expect(controller.getSnapshot().items[0]?.uploadedBytes).toBe(file.size);

		// 测试取消：新建第二个任务并立即取消
		const file2 = createTestFile("XXXXYYYY", "cancel-me.bin");
		(api.uploads.create as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			skipped: false,
			task: createTask({
				id: "cancel-1",
				name: "cancel-me.bin",
				size: file2.size,
				chunkSize: 4,
			}),
		});
		const cancelEvents: UploadControllerEvent[] = [];
		const controller2 = new UploadController({
			api,
			fetch: vi.fn(
				async (_input, init) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							reject(new DOMException("aborted", "AbortError"));
						});
					}),
			) as unknown as typeof globalThis.fetch,
			handleStore,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			onEvent: (event) => cancelEvents.push(event),
		});

		await controller2.enqueueSelection(
			{ files: [{ file: file2, path: "cancel-me.bin" }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);
		await waitFor(
			() => controller2.getSnapshot().items[0]?.status === "uploading",
		);
		await controller2.cancel("cancel-1");

		expect(controller2.getSnapshot().items).toHaveLength(0);
		expect(api.uploads.cancel).toHaveBeenCalledWith({
			id: "cancel-1",
			leaseId: "lease-pause",
		});
		expect(handleStore.remove).toHaveBeenCalledWith("cancel-1");
		expect(cancelEvents).toContainEqual({
			type: "cancelled",
			taskId: "cancel-1",
		});

		resolveChunkGate();
		controller.dispose();
		controller2.dispose();
	});

	it("跨标签页租约：获取失败进入 waiting；心跳续期并支持 releaseBeacon 释放", async () => {
		const file = createTestFile("12345678", "locked.bin");
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "locked-1",
						name: "locked.bin",
						size: file.size,
						chunkSize: 4,
					}),
				})),
				lease: vi.fn(async () => ({ held: false })),
			},
		});

		const controllerWaiting = new UploadController({
			api,
			fetch: vi.fn() as unknown as typeof globalThis.fetch,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
		});

		await controllerWaiting.enqueueSelection(
			{ files: [{ file, path: "locked.bin" }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);
		await waitFor(
			() => controllerWaiting.getSnapshot().items[0]?.status === "waiting",
		);
		expect(controllerWaiting.getSnapshot().items[0]?.error).toBe(
			"另一个标签页正在上传此文件",
		);
		controllerWaiting.dispose();

		// 测试心跳续期与 releaseBeacon
		let heartbeats = 0;
		const heartbeatApi = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "hb-1",
						name: "hb.bin",
						size: file.size,
						chunkSize: 4,
					}),
				})),
				lease: vi.fn(async (input) => {
					if (input.action === "acquire") {
						return { held: true, leaseId: "lease-hb", uploadedBytes: 0 };
					}
					if (input.action === "heartbeat") {
						heartbeats += 1;
						return { held: true, leaseId: "lease-hb" };
					}
					return { held: false };
				}),
			},
		});

		const beaconCalls: { url: string; body: string }[] = [];
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/rpc/uploads/lease")) {
					beaconCalls.push({ url, body: String(init?.body ?? "") });
					return new Response(JSON.stringify({ ok: true }), { status: 200 });
				}
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("aborted", "AbortError"));
					});
				});
			},
		) as unknown as typeof globalThis.fetch;

		const controllerHb = new UploadController({
			api: heartbeatApi,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			heartbeatIntervalMs: 25,
		});

		await controllerHb.enqueueSelection(
			{ files: [{ file, path: "hb.bin" }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(() => heartbeats >= 2);
		controllerHb.releaseBeacon();

		expect(beaconCalls).toHaveLength(1);
		expect(beaconCalls[0]?.url).toBe("http://localhost:3000/rpc/uploads/lease");
		expect(JSON.parse(beaconCalls[0]?.body ?? "{}")).toEqual({
			json: { id: "hb-1", action: "release", leaseId: "lease-hb" },
		});
		controllerHb.dispose();
	});

	it("跨刷新恢复：有可读句柄自动续传完成，无句柄进入 needs-file", async () => {
		const resumableFile = createTestFile("hello", "with-handle.bin");
		const handle = createMockHandle(resumableFile);
		const handleStore = createMemoryHandleStore({
			"restore-with-handle": handle,
		});

		const api = createMockApi({
			uploads: {
				list: vi.fn(async () => ({
					items: [
						createTask({
							id: "restore-with-handle",
							name: "with-handle.bin",
							size: resumableFile.size,
							chunkSize: 10,
							status: "uploading",
						}),
						createTask({
							id: "restore-no-handle",
							name: "without-handle.bin",
							size: 20,
							chunkSize: 10,
							status: "uploading",
						}),
					],
				})),
				complete: vi.fn(async () => ({ node: { name: "with-handle.bin" } })),
			},
		});

		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				const body = init?.body as Blob;
				return new Response(
					JSON.stringify({
						uploadedBytes: offset + body.size,
						completed: true,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			handleStore,
			serverBaseUrl: "http://localhost:3000",
			restorePumpDelayMs: 0,
			pumpDelayMs: 0,
		});

		await controller.restore();

		await waitFor(
			() =>
				controller
					.getSnapshot()
					.items.find((i) => i.id === "restore-with-handle")?.status ===
				"completed",
		);

		const items = controller.getSnapshot().items;
		expect(items.find((i) => i.id === "restore-with-handle")?.status).toBe(
			"completed",
		);
		expect(items.find((i) => i.id === "restore-no-handle")?.status).toBe(
			"needs-file",
		);
		controller.dispose();
	});

	it("并发上限控制：同时活跃任务不超过 maxConcurrentUploads，完成后自动补位", async () => {
		const files = [
			createTestFile("AAAA", "f1.bin"),
			createTestFile("BBBB", "f2.bin"),
			createTestFile("CCCC", "f3.bin"),
			createTestFile("DDDD", "f4.bin"),
		];

		let inFlight = 0;
		let peakInFlight = 0;
		const resolvers: (() => void)[] = [];

		const api = createMockApi();
		const fetchMock = vi.fn(
			async (_input: RequestInfo | URL, init?: RequestInit) => {
				inFlight += 1;
				peakInFlight = Math.max(peakInFlight, inFlight);
				const body = init?.body as Blob;
				await new Promise<void>((resolve) => {
					resolvers.push(resolve);
				});
				inFlight -= 1;
				return new Response(
					JSON.stringify({ uploadedBytes: body.size, completed: true }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			maxConcurrentUploads: 2,
			pumpDelayMs: 0,
		});

		await controller.enqueueSelection(
			{
				files: files.map((file) => ({ file, path: file.name })),
				folders: [],
			},
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(() => resolvers.length === 2);
		expect(inFlight).toBe(2);
		expect(peakInFlight).toBe(2);

		// 放行前 2 个，自动拉起后 2 个
		resolvers.shift()?.();
		resolvers.shift()?.();
		await waitFor(() => resolvers.length === 2);
		expect(peakInFlight).toBe(2);

		resolvers.shift()?.();
		resolvers.shift()?.();
		await waitFor(() =>
			controller
				.getSnapshot()
				.items.every((item) => item.status === "completed"),
		);

		expect(peakInFlight).toBe(2);
		expect(controller.getSnapshot().overall.completed).toBe(4);
		controller.dispose();
	});

	it("快速连续调用 pauseAll 与 resumeAll 时严格串行化服务端状态迁移，不遗留已暂停任务", async () => {
		const files = [
			createTestFile("AAAA1111", "race-1.bin"),
			createTestFile("BBBB2222", "race-2.bin"),
			createTestFile("CCCC3333", "race-3.bin"),
		];
		const uploadedOnServer = new Map<string, number>();
		const rpcOrder: string[] = [];
		const pauseGates = new Map<string, () => void>();
		const leaseReleaseGates = new Map<string, () => void>();
		let holdReleaseAndPause = true;
		let activeFetchCount = 0;

		let twoUploading!: () => void;
		const twoUploadingPromise = new Promise<void>((resolve) => {
			twoUploading = resolve;
		});

		const api = createMockApi({
			uploads: {
				lease: vi.fn(async (input) => {
					if (input.action === "acquire") {
						return {
							held: true,
							leaseId: `lease-${input.id}`,
							uploadedBytes: uploadedOnServer.get(input.id) ?? 0,
						};
					}
					if (input.action === "release" && holdReleaseAndPause) {
						await new Promise<void>((resolve) => {
							leaseReleaseGates.set(input.id, resolve);
						});
						rpcOrder.push(`lease-release:${input.id}`);
					}
					return { held: true, leaseId: input.leaseId };
				}),
				pause: vi.fn(async ({ id }) => {
					if (holdReleaseAndPause) {
						await new Promise<void>((resolve) => {
							pauseGates.set(id, resolve);
						});
					}
					rpcOrder.push(`pause:${id}`);
					return { ok: true };
				}),
				resume: vi.fn(async ({ id }) => {
					rpcOrder.push(`resume:${id}`);
					return { ok: true };
				}),
			},
		});

		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const taskId = url.pathname.split("/")[3] ?? "unknown";
				const offset = Number(url.searchParams.get("offset"));
				const body = init?.body as Blob;

				if (holdReleaseAndPause) {
					activeFetchCount += 1;
					if (activeFetchCount === 2) {
						twoUploading();
					}
					await new Promise<void>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							reject(new DOMException("aborted", "AbortError"));
						});
					});
				}

				const nextOffset = offset + body.size;
				uploadedOnServer.set(taskId, nextOffset);
				return new Response(
					JSON.stringify({
						uploadedBytes: nextOffset,
						completed: nextOffset >= 8,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			maxConcurrentUploads: 2,
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
		});

		await controller.enqueueSelection(
			{
				files: files.map((file) => ({ file, path: file.name })),
				folders: [],
			},
			{ parentId: null, conflict: "keepBoth" },
		);

		await twoUploadingPromise;
		await waitFor(
			() =>
				controller.getSnapshot().items.filter((i) => i.status === "uploading")
					.length === 2,
		);

		// 立即连续触发 pauseAll() 与 resumeAll()，此时 lease(release) 与 uploads.pause 均处于挂起状态
		const pauseAllPromise = controller.pauseAll();
		await waitFor(() => leaseReleaseGates.size === 2 && pauseGates.size === 1);
		const resumeAllPromise = controller.resumeAll();

		// 放行挂起的 releaseLease 与 uploads.pause，并允许后续分片正常完成
		holdReleaseAndPause = false;
		for (const release of leaseReleaseGates.values()) {
			release();
		}
		for (const release of pauseGates.values()) {
			release();
		}

		await Promise.all([pauseAllPromise, resumeAllPromise]);

		await waitFor(() =>
			controller
				.getSnapshot()
				.items.every((item) => item.status === "completed"),
		);

		const snapshot = controller.getSnapshot();
		expect(snapshot.items.some((item) => item.status === "paused")).toBe(false);
		expect(snapshot.overall.completed).toBe(3);

		// 验证每个任务的 pause RPC 均先于对应的 resume RPC 完成
		for (const taskId of ["task-1", "task-2", "task-3"]) {
			const pauseIndex = rpcOrder.indexOf(`pause:${taskId}`);
			const resumeIndex = rpcOrder.indexOf(`resume:${taskId}`);
			expect(pauseIndex).toBeGreaterThanOrEqual(0);
			expect(resumeIndex).toBeGreaterThan(pauseIndex);
		}
		for (const taskId of ["task-1", "task-2"]) {
			const releaseIndex = rpcOrder.indexOf(`lease-release:${taskId}`);
			const pauseIndex = rpcOrder.indexOf(`pause:${taskId}`);
			expect(releaseIndex).toBeGreaterThanOrEqual(0);
			expect(pauseIndex).toBeGreaterThan(releaseIndex);
		}

		controller.dispose();
	});

	it("acquire 租约在 cancel 之后返回时立即释放服务端租约，不写入 leaseStore 且不残留僵尸 runtime", async () => {
		const file = createTestFile("01234567", "cancel-acquire.bin");
		const leaseCalls: Array<{ action: string; leaseId?: string }> = [];
		let fetchCalls = 0;

		let markAcquireStarted!: () => void;
		const acquireStarted = new Promise<void>((resolve) => {
			markAcquireStarted = resolve;
		});
		let resolveAcquire!: (value: {
			held: boolean;
			leaseId?: string;
			uploadedBytes?: number;
		}) => void;
		const acquireGate = new Promise<{
			held: boolean;
			leaseId?: string;
			uploadedBytes?: number;
		}>((resolve) => {
			resolveAcquire = resolve;
		});

		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "p4",
						name: "cancel-acquire.bin",
						size: file.size,
						chunkSize: 4,
					}),
				})),
				lease: vi.fn(async (input) => {
					leaseCalls.push({ action: input.action, leaseId: input.leaseId });
					if (input.action === "acquire") {
						markAcquireStarted();
						return acquireGate;
					}
					return { held: false, leaseId: input.leaseId };
				}),
			},
		});

		const fetchMock = vi.fn(async () => {
			fetchCalls += 1;
			return new Response(null, { status: 200 });
		}) as unknown as typeof globalThis.fetch;

		const leaseStore = createMemoryLeaseStore();
		const controller = new UploadController({
			api,
			fetch: fetchMock,
			leaseStore,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
		});

		await controller.enqueueSelection(
			{ files: [{ file, path: "cancel-acquire.bin" }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await acquireStarted;
		await controller.cancel("p4");

		expect(controller.getSnapshot().items).toHaveLength(0);
		expect(leaseStore.get("p4")).toBeNull();

		resolveAcquire({
			held: true,
			leaseId: "lease-p4-orphan",
			uploadedBytes: 0,
		});

		await waitFor(() => leaseCalls.some((call) => call.action === "release"));
		await new Promise((resolve) => setTimeout(resolve, 20));

		const internals = controller as unknown as {
			runtimes: Map<string, unknown>;
		};
		expect(fetchCalls).toBe(0);
		expect(leaseCalls).toEqual([
			{ action: "acquire", leaseId: expect.any(String) },
			{ action: "release", leaseId: "lease-p4-orphan" },
		]);
		expect(leaseStore.get("p4")).toBeNull();
		expect(internals.runtimes.has("p4")).toBe(false);
		expect(controller.getSnapshot().items).toHaveLength(0);

		controller.dispose();
	});

	it("replaceFile 的 resume RPC 在途时调用 pause 仍严格串行化并收敛为 paused", async () => {
		const oldFile = createTestFile("OLD1", "replace-race.bin");
		const newFile = createTestFile("NEW2", "replace-race.bin");
		const rpcLog: string[] = [];
		let serverStatus = "queued";
		let holdFirstUpload = true;
		let uploadedPayload = "";

		let markUploadStarted!: () => void;
		const uploadStarted = new Promise<void>((resolve) => {
			markUploadStarted = resolve;
		});

		let holdResume = true;
		let markResumeStarted!: () => void;
		const resumeStarted = new Promise<void>((resolve) => {
			markResumeStarted = resolve;
		});
		let resolveResume!: () => void;
		const resumeGate = new Promise<void>((resolve) => {
			resolveResume = resolve;
		});

		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "p5b",
						name: "replace-race.bin",
						size: oldFile.size,
						chunkSize: 4,
					}),
				})),
				pause: vi.fn(async () => {
					rpcLog.push("pause");
					serverStatus = "paused";
					return { ok: true };
				}),
				resume: vi.fn(async () => {
					if (holdResume) {
						markResumeStarted();
						await resumeGate;
					}
					rpcLog.push("resume");
					serverStatus = "resuming";
					return { ok: true };
				}),
				complete: vi.fn(async () => ({ node: { name: "replace-race.bin" } })),
			},
		});

		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				const body = init?.body as Blob;

				if (holdFirstUpload) {
					holdFirstUpload = false;
					markUploadStarted();
					await new Promise<void>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							reject(new DOMException("aborted", "AbortError"));
						});
					});
				}

				uploadedPayload = await body.text();
				const nextOffset = offset + body.size;
				return new Response(
					JSON.stringify({
						uploadedBytes: nextOffset,
						completed: nextOffset >= newFile.size,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
		});

		await controller.enqueueSelection(
			{ files: [{ file: oldFile, path: "replace-race.bin" }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await uploadStarted;
		await controller.pause("p5b");
		expect(controller.getSnapshot().items[0]?.status).toBe("paused");

		const replacePromise = controller.replaceFile("p5b", newFile);
		await resumeStarted;

		const secondPausePromise = controller.pause("p5b");
		holdResume = false;
		resolveResume();

		await Promise.all([replacePromise, secondPausePromise]);
		await new Promise((resolve) => setTimeout(resolve, 20));

		const internals = controller as unknown as {
			pausePromises: Map<string, Promise<void>>;
			resumePromises: Map<string, Promise<void>>;
		};
		expect(rpcLog).toEqual(["pause", "resume", "pause"]);
		expect(rpcLog.at(-1)).toBe("pause");
		expect(serverStatus).toBe("paused");
		expect(controller.getSnapshot().items[0]?.status).toBe("paused");
		expect(internals.resumePromises.size).toBe(0);
		expect(internals.pausePromises.size).toBe(0);

		// 再次恢复应使用替换后的新文件完成上传
		await controller.resume("p5b");
		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);
		expect(uploadedPayload).toBe("NEW2");

		controller.dispose();
	});

	async function startChunkedUpload(options: {
		taskId: string;
		name: string;
		content: string;
		fetch: typeof globalThis.fetch;
		onEvent?: (event: UploadControllerEvent) => void;
	}): Promise<{ controller: UploadController; file: File }> {
		const file = createTestFile(options.content, options.name);
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: options.taskId,
						name: options.name,
						size: file.size,
						chunkSize: 4,
					}),
				})),
			},
		});
		const controller = new UploadController({
			api,
			fetch: options.fetch,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
			onEvent: options.onEvent,
		});
		await controller.enqueueSelection(
			{ files: [{ file, path: options.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);
		return { controller, file };
	}

	it("分片请求携带租约标识，失败重试沿用同一租约", async () => {
		const chunkHeaders: Array<Headers | undefined> = [];
		let failOnce = true;
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				chunkHeaders.push(new Headers(init?.headers));
				if (offset === 4 && failOnce) {
					failOnce = false;
					return new Response("temporary error", { status: 502 });
				}
				const body = init?.body as Blob;
				const nextOffset = offset + body.size;
				return new Response(
					JSON.stringify({
						uploadedBytes: nextOffset,
						completed: nextOffset >= 10,
					}),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			},
		) as unknown as typeof globalThis.fetch;

		const { controller } = await startChunkedUpload({
			taskId: "lease-header-1",
			name: "lease-header.bin",
			content: "0123456789",
			fetch: fetchMock,
		});

		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);

		// 分片 0、4（失败后重试）、8，共 4 次请求，全部携带同一租约标识
		expect(chunkHeaders).toHaveLength(4);
		for (const headers of chunkHeaders) {
			expect(headers?.get("x-upload-lease")).toBe("lease-lease-header-1");
		}
		controller.dispose();
	});

	it("租约失效后重新取租约、对齐进度再重发", async () => {
		const file = createTestFile("01234567", "lease-retry.bin");
		let acquireCalls = 0;
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "lease-retry-1",
						name: file.name,
						size: file.size,
						chunkSize: 4,
					}),
				})),
				lease: vi.fn(async (input) => {
					if (input.action !== "acquire") {
						return { held: true, leaseId: input.leaseId };
					}
					acquireCalls += 1;
					// 第一次取到 0，被接管后重取时服务端已有 4 字节。
					return {
						held: true,
						leaseId: "lease-retry",
						uploadedBytes: acquireCalls === 1 ? 0 : 4,
					};
				}),
				get: vi.fn(async () => ({
					task: createTask({
						id: "lease-retry-1",
						name: file.name,
						size: file.size,
						uploadedBytes: 4,
						status: "uploading",
						chunkSize: 4,
					}),
				})),
			},
		});

		const offsets: number[] = [];
		let rejectedOnce = false;
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				offsets.push(offset);
				if (!rejectedOnce) {
					rejectedOnce = true;
					return chunkError(
						"lease_lost",
						"上传租约已失效，请重新获取后重试",
						403,
					);
				}
				const body = init?.body as Blob;
				const next = offset + body.size;
				return chunkOk(next, next >= file.size);
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
		});
		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);

		// 失败的那片（0）之后，客户端重取租约、对齐到服务端的 4，再从 4 继续。
		expect(offsets).toEqual([0, 4]);
		expect(acquireCalls).toBe(2);
		expect(api.uploads.get).toHaveBeenCalledWith({ id: "lease-retry-1" });
		expect(controller.getSnapshot().items[0]?.uploadedBytes).toBe(file.size);
		controller.dispose();
	});

	it("租约被另一个标签页接管时停止写入并进入等待", async () => {
		const file = createTestFile("0123456789AB", "taken-over.bin");
		let heartbeats = 0;
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "taken-over-1",
						name: file.name,
						size: file.size,
						chunkSize: 4,
					}),
				})),
				lease: vi.fn(async (input) => {
					if (input.action === "acquire") {
						return { held: true, leaseId: "lease-old-tab", uploadedBytes: 0 };
					}
					if (input.action === "heartbeat") {
						heartbeats += 1;
						return { held: false };
					}
					return { held: false };
				}),
			},
		});

		let chunkCalls = 0;
		const fetchMock = vi.fn(
			async (_input: RequestInfo | URL, init?: RequestInit) => {
				chunkCalls += 1;
				return new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						reject(new DOMException("aborted", "AbortError"));
					});
				});
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			heartbeatIntervalMs: 15,
		});
		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "waiting",
		);
		const callsWhenStopped = chunkCalls;
		await new Promise((resolve) => setTimeout(resolve, 60));

		expect(heartbeats).toBeGreaterThanOrEqual(1);
		expect(chunkCalls).toBe(callsWhenStopped);
		expect(chunkCalls).toBe(1);
		expect(controller.getSnapshot().items[0]?.error).toBe(
			"另一个标签页正在上传此文件",
		);
		controller.dispose();
	});

	it("偏移错位后拉取任务对齐游标，从服务端进度继续", async () => {
		const file = createTestFile("01234567", "offset-align.bin");
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "offset-align-1",
						name: file.name,
						size: file.size,
						chunkSize: 4,
					}),
				})),
				get: vi.fn(async () => ({
					task: createTask({
						id: "offset-align-1",
						name: file.name,
						size: file.size,
						uploadedBytes: 4,
						status: "uploading",
						chunkSize: 4,
					}),
				})),
			},
		});

		const offsets: number[] = [];
		let conflictedOnce = false;
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				offsets.push(offset);
				if (!conflictedOnce) {
					conflictedOnce = true;
					return chunkError(
						"offset_conflict",
						"上传进度已被其他写入者推进，请重新对齐后继续",
						409,
					);
				}
				const body = init?.body as Blob;
				const next = offset + body.size;
				return chunkOk(next, next >= file.size);
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
		});
		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);

		expect(offsets).toEqual([0, 4]);
		expect(api.uploads.get).toHaveBeenCalledWith({ id: "offset-align-1" });
		controller.dispose();
	});

	it("临时数据缺失后游标归零，从 0 重新发送", async () => {
		const file = createTestFile("01234567", "temp-reset.bin");
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "temp-reset-1",
						name: file.name,
						size: file.size,
						chunkSize: 4,
					}),
				})),
				lease: vi.fn(async () => ({
					held: true,
					leaseId: "lease-temp-reset",
					uploadedBytes: 4,
				})),
			},
		});

		const offsets: number[] = [];
		let missingOnce = false;
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				offsets.push(offset);
				if (!missingOnce) {
					missingOnce = true;
					return chunkError(
						"temp_missing",
						"服务器临时分片已丢失，请重新开始上传",
						409,
					);
				}
				const body = init?.body as Blob;
				const next = offset + body.size;
				return chunkOk(next, next >= file.size);
			},
		) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
		});
		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);

		// 服务端进度是 4，临时数据缺失后归零，从 0 重传（0、4）。
		expect(offsets).toEqual([4, 0, 4]);
		expect(controller.getSnapshot().items[0]?.uploadedBytes).toBe(file.size);
		controller.dispose();
	});

	it("云端完成返回 temp_missing 时进度与分片清单一并归零，resume 从 0 重传", async () => {
		const file = createTestFile("01234567", "cloud-reset.bin");
		let completeCloudCalls = 0;
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "cloud-reset-1",
						name: file.name,
						size: file.size,
						chunkSize: 4,
						mode: "cloud",
					}),
				})),
				completeCloud: vi.fn(async () => {
					completeCloudCalls += 1;
					if (completeCloudCalls === 1) {
						throw Object.assign(
							new Error("云端上传已失效，已重置，请重新上传"),
							{ data: { uploadCode: "temp_missing" } },
						);
					}
					return { node: { name: "cloud-reset.bin" } };
				}),
			},
		});

		const partNumbers: number[] = [];
		const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
			const url = new URL(String(input));
			const partNumber = Number(url.pathname.split("/part-")[1] ?? 0);
			partNumbers.push(partNumber);
			return new Response(null, {
				status: 200,
				headers: { ETag: `"etag-${partNumber}"` },
			});
		}) as unknown as typeof globalThis.fetch;

		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
		});
		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(() => controller.getSnapshot().items[0]?.status === "failed");
		expect(controller.getSnapshot().items[0]?.uploadedBytes).toBe(0);
		expect(partNumbers).toEqual([1, 2]);

		await controller.resume("cloud-reset-1");
		await waitFor(
			() => controller.getSnapshot().items[0]?.status === "completed",
		);

		// 重置后从第 1 片重新开始，而不是沿用第一次的分片清单。
		expect(partNumbers).toEqual([1, 2, 1, 2]);
		expect(controller.getSnapshot().items[0]?.uploadedBytes).toBe(file.size);
		expect(api.uploads.completeCloud).toHaveBeenCalledTimes(2);
		controller.dispose();
	});

	it("错误体带 message 时展示可读文案，不再落原始 JSON，重试次数不变", async () => {
		const rawBody = JSON.stringify({
			error: "read_only",
			message: "文件空间正在同步，暂时处于只读状态",
		});
		const fetchMock = vi.fn(
			async () =>
				new Response(rawBody, {
					status: 403,
					headers: { "Content-Type": "application/json" },
				}),
		) as unknown as typeof globalThis.fetch;
		const events: UploadControllerEvent[] = [];
		const { controller } = await startChunkedUpload({
			taskId: "read-only-1",
			name: "read-only.bin",
			content: "01234567",
			fetch: fetchMock,
			onEvent: (event) => events.push(event),
		});

		await waitFor(() => controller.getSnapshot().items[0]?.status === "failed");

		expect(controller.getSnapshot().items[0]?.error).toBe(
			"文件空间正在同步，暂时处于只读状态",
		);
		expect(events).toContainEqual({
			type: "failed",
			taskId: "read-only-1",
			name: "read-only.bin",
			message: "文件空间正在同步，暂时处于只读状态",
		});
		expect(fetchMock).toHaveBeenCalledTimes(3);
		controller.dispose();
	});

	it("错误码未知的 JSON 错误体退回响应原文", async () => {
		const rawBody = JSON.stringify({
			error: "CONFLICT",
			message: "上传偏移量与服务器记录不一致",
		});
		const fetchMock = vi.fn(
			async () =>
				new Response(rawBody, {
					status: 409,
					headers: { "Content-Type": "application/json" },
				}),
		) as unknown as typeof globalThis.fetch;
		const { controller } = await startChunkedUpload({
			taskId: "unknown-code-1",
			name: "unknown-code.bin",
			content: "01234567",
			fetch: fetchMock,
		});

		await waitFor(() => controller.getSnapshot().items[0]?.status === "failed");

		expect(controller.getSnapshot().items[0]?.error).toBe(rawBody);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		controller.dispose();
	});

	it("错误体不是 JSON 时退回原文，重试次数与改造前一致", async () => {
		const rawBody = "服务器临时分片已丢失，请重新开始上传";
		const fetchMock = vi.fn(
			async () => new Response(rawBody, { status: 409 }),
		) as unknown as typeof globalThis.fetch;
		const { controller } = await startChunkedUpload({
			taskId: "plain-error-1",
			name: "plain-error.bin",
			content: "01234567",
			fetch: fetchMock,
		});

		await waitFor(() => controller.getSnapshot().items[0]?.status === "failed");

		expect(controller.getSnapshot().items[0]?.error).toBe(rawBody);
		expect(fetchMock).toHaveBeenCalledTimes(3);
		controller.dispose();
	});

	it("创建时按 uploadCode 识别配额超限并触发 quota-exceeded 事件", async () => {
		const file = createTestFile("abc", "quota-create.bin");
		const events: UploadControllerEvent[] = [];
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => {
					throw Object.assign(new Error("后端文案可以随时调整"), {
						data: { uploadCode: "quota_exceeded" },
					});
				}),
			},
		});
		const controller = new UploadController({
			api,
			fetch: vi.fn() as unknown as typeof globalThis.fetch,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			onEvent: (event) => events.push(event),
		});

		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		expect(events).toContainEqual({
			type: "quota-exceeded",
			message: "后端文案可以随时调整",
		});
		expect(events.some((event) => event.type === "create-failed")).toBe(false);
		controller.dispose();
	});

	it("创建失败时即使文案含配额字样，没有 uploadCode 也不当成配额超限", async () => {
		const file = createTestFile("abc", "plain-create-fail.bin");
		const events: UploadControllerEvent[] = [];
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => {
					throw new Error("配额相关文案但这不是配额错误");
				}),
			},
		});
		const controller = new UploadController({
			api,
			fetch: vi.fn() as unknown as typeof globalThis.fetch,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			onEvent: (event) => events.push(event),
		});

		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		expect(events).toContainEqual({
			type: "create-failed",
			name: file.name,
			message: "配额相关文案但这不是配额错误",
		});
		expect(events.some((event) => event.type === "quota-exceeded")).toBe(false);
		controller.dispose();
	});

	it("完成阶段配额超限按 uploadCode 触发 quota-exceeded，而不是普通失败事件", async () => {
		const file = createTestFile("01234567", "quota-complete.bin");
		const events: UploadControllerEvent[] = [];
		const api = createMockApi({
			uploads: {
				create: vi.fn(async () => ({
					skipped: false,
					task: createTask({
						id: "quota-complete-1",
						name: file.name,
						size: file.size,
						chunkSize: 4,
					}),
				})),
				complete: vi.fn(async () => {
					throw Object.assign(new Error("存储空间不足"), {
						data: { uploadCode: "quota_exceeded" },
					});
				}),
			},
		});
		const fetchMock = vi.fn(
			async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = new URL(String(input));
				const offset = Number(url.searchParams.get("offset"));
				const body = init?.body as Blob;
				const nextOffset = offset + body.size;
				return chunkOk(nextOffset, nextOffset >= file.size);
			},
		) as unknown as typeof globalThis.fetch;
		const controller = new UploadController({
			api,
			fetch: fetchMock,
			serverBaseUrl: "http://localhost:3000",
			pumpDelayMs: 0,
			retryDelayBaseMs: 0,
			onEvent: (event) => events.push(event),
		});

		await controller.enqueueSelection(
			{ files: [{ file, path: file.name }], folders: [] },
			{ parentId: null, conflict: "keepBoth" },
		);

		await waitFor(() => controller.getSnapshot().items[0]?.status === "failed");
		expect(events).toContainEqual({
			type: "quota-exceeded",
			message: "存储空间不足",
		});
		expect(events.some((event) => event.type === "failed")).toBe(false);
		expect(api.uploads.complete).toHaveBeenCalledWith({
			id: "quota-complete-1",
			leaseId: "lease-quota-complete-1",
		});
		controller.dispose();
	});

	it("网络错误仍按原逻辑退避重试，超过次数后落到失败状态", async () => {
		const fetchMock = vi.fn(async () => {
			throw new Error("network down");
		}) as unknown as typeof globalThis.fetch;
		const { controller } = await startChunkedUpload({
			taskId: "network-error-1",
			name: "network-error.bin",
			content: "01234567",
			fetch: fetchMock,
		});

		await waitFor(() => controller.getSnapshot().items[0]?.status === "failed");

		expect(controller.getSnapshot().items[0]?.error).toBe("network down");
		expect(fetchMock).toHaveBeenCalledTimes(3);
		controller.dispose();
	});
});
