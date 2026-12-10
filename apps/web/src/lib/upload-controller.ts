import type { UploadTask } from "./api-types";
import {
	type DirectorySelection,
	ensureReadPermission,
	type FsFileHandle,
} from "./fs-access";
import {
	loadUploadHandle,
	removeUploadHandle,
	saveUploadHandle,
} from "./upload-idb";
import {
	parseUploadErrorBody,
	readUploadErrorCode,
	UPLOAD_LEASE_HEADER,
	type UploadErrorCode,
	UploadRequestError,
} from "./upload-protocol";

export type UploadItemStatus = UploadTask["status"] | "needs-file" | "waiting";

export type UploadItem = {
	id: string;
	name: string;
	relativePath: string | null;
	size: number;
	uploadedBytes: number;
	status: UploadItemStatus;
	error: string | null;
	mode: "local" | "cloud";
	chunkSize: number;
	connectionId: string;
	parentId: string | null;
	speed: number;
	updatedAt: string;
};

export type ConflictPolicy = "keepBoth" | "overwrite" | "skip";

export type UploadOverall = {
	total: number;
	uploaded: number;
	progress: number;
	speed: number;
	active: number;
	failed: number;
	completed: number;
};

export type UploadSnapshot = {
	items: UploadItem[];
	enqueuing: boolean;
	overall: UploadOverall;
};

export type UploadControllerEvent =
	| { type: "completed"; taskId: string; name: string }
	| { type: "failed"; taskId: string; name: string; message: string }
	| { type: "enqueued"; count: number }
	| { type: "skipped"; count: number }
	| { type: "conflicts"; count: number }
	| { type: "quota-exceeded"; message: string }
	| { type: "create-failed"; name: string; message: string }
	| { type: "cancelled"; taskId: string }
	| { type: "error"; message: string };

export type UploadApiPort = {
	uploads: {
		list: () => Promise<{ items: UploadTask[] }>;
		create: (input: {
			parentId: string | null;
			name: string;
			size: number;
			mimeType?: string;
			relativePath?: string;
			conflict: ConflictPolicy;
		}) => Promise<{ skipped?: boolean; task?: UploadTask | null }>;
		lease: (input: {
			id: string;
			action: "acquire" | "heartbeat" | "release";
			leaseId?: string;
		}) => Promise<{
			held: boolean;
			leaseId?: string | null;
			uploadedBytes?: number;
		}>;
		pause: (input: { id: string }) => Promise<unknown>;
		resume: (input: { id: string }) => Promise<unknown>;
		cancel: (input: { id: string; leaseId?: string }) => Promise<unknown>;
		get: (input: { id: string }) => Promise<{ task: UploadTask }>;
		complete: (input: {
			id: string;
			leaseId?: string;
		}) => Promise<{ node: { name: string } }>;
		presign: (input: {
			id: string;
			partNumbers: number[];
			leaseId: string;
		}) => Promise<{ parts: { partNumber: number; url: string }[] }>;
		completeCloud: (input: {
			id: string;
			leaseId?: string;
			parts: { partNumber: number; etag: string }[];
		}) => Promise<{ node: { name: string } }>;
	};
	files: {
		createFolder: (input: {
			parentId: string | null;
			name: string;
		}) => Promise<{ node: { id: string } }>;
		list: (input: {
			parentId: string | null;
			limit?: number;
		}) => Promise<{ items: { id: string; type: string; name: string }[] }>;
	};
	settings: {
		get: () => Promise<{ quota: { maxConcurrentUploads?: number } }>;
	};
};

export type UploadHandleStore = {
	save: (taskId: string, handle: FsFileHandle) => Promise<void>;
	load: (taskId: string) => Promise<FsFileHandle | null>;
	remove: (taskId: string) => Promise<void>;
	ensureReadPermission: (handle: FsFileHandle) => Promise<boolean>;
};

export type UploadLeaseStore = {
	get: (taskId: string) => string | null;
	set: (taskId: string, leaseId: string | null | undefined) => void;
};

export type UploadControllerOptions = {
	api: UploadApiPort;
	fetch?: typeof globalThis.fetch;
	handleStore?: UploadHandleStore;
	leaseStore?: UploadLeaseStore;
	serverBaseUrl: string | (() => string);
	maxConcurrentUploads?: number;
	heartbeatIntervalMs?: number;
	retryDelayBaseMs?: number;
	pumpDelayMs?: number;
	restorePumpDelayMs?: number;
	now?: () => number;
	onEvent?: (event: UploadControllerEvent) => void;
};

type Runtime = {
	abort: AbortController | null;
	file: File | null;
	handle: FsFileHandle | null;
	paused: boolean;
	cancelled: boolean;
	leaseHeld: boolean;
	leaseId: string | null;
	heartbeat: ReturnType<typeof setInterval> | null;
	lastBytes: number;
	lastAt: number;
	speed: number;
	running: boolean;
};

type CloudPart = { partNumber: number; etag: string };

/** 一次上传的运行态：三条分片恢复路径共用同一份入参。 */
type PartRecoveryContext = {
	id: string;
	runtime: Runtime;
	signal: AbortSignal;
	onProgress: (uploadedBytes: number) => void;
};

const LEASE_STORAGE_PREFIX = "cloudstorage:upload-lease:v1:";

/** 同一个任务的按错误码恢复次数上限，避免协议异常时无限重取。 */
const MAX_PART_RECOVERIES = 3;

/** 租约被别的标签页持有时的统一提示。 */
const LEASE_WAITING_MESSAGE = "另一个标签页正在上传此文件";

/**
 * 租约被别人接管时停止写入：任务进入 waiting，旧标签页不再发送分片。
 * 与普通失败不同，这里不改任务状态（服务端仍在别人的租约下继续）。
 */
class UploadWaitingError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UploadWaitingError";
	}
}

const ACTIVE_STATUSES = new Set<UploadItemStatus>([
	"queued",
	"uploading",
	"resuming",
]);

export const EMPTY_UPLOAD_SNAPSHOT: UploadSnapshot = {
	items: [],
	enqueuing: false,
	overall: {
		total: 0,
		uploaded: 0,
		progress: 0,
		speed: 0,
		active: 0,
		failed: 0,
		completed: 0,
	},
};

export function createBrowserHandleStore(): UploadHandleStore {
	return {
		save: saveUploadHandle,
		load: loadUploadHandle,
		remove: removeUploadHandle,
		ensureReadPermission,
	};
}

export function createSessionLeaseStore(): UploadLeaseStore {
	return {
		get(id: string): string | null {
			try {
				if (typeof window === "undefined") {
					return null;
				}
				return window.sessionStorage.getItem(`${LEASE_STORAGE_PREFIX}${id}`);
			} catch {
				return null;
			}
		},
		set(id: string, leaseId: string | null | undefined) {
			try {
				if (typeof window === "undefined") {
					return;
				}
				const key = `${LEASE_STORAGE_PREFIX}${id}`;
				if (leaseId) {
					window.sessionStorage.setItem(key, leaseId);
				} else {
					window.sessionStorage.removeItem(key);
				}
			} catch {
				// 会话存储不可用时仍可通过租约过期恢复。
			}
		},
	};
}

function createMemoryLeaseStore(): UploadLeaseStore {
	const store = new Map<string, string>();
	return {
		get: (id) => store.get(id) ?? null,
		set: (id, leaseId) => {
			if (leaseId) {
				store.set(id, leaseId);
			} else {
				store.delete(id);
			}
		},
	};
}

function createNoopHandleStore(): UploadHandleStore {
	return {
		save: async () => undefined,
		load: async () => null,
		remove: async () => undefined,
		ensureReadPermission: async () => false,
	};
}

function formatError(error: unknown): string {
	if (error instanceof Error && error.message) {
		return error.message;
	}
	if (typeof error === "string") {
		return error;
	}
	return "操作失败，请稍后重试";
}

function toItem(task: UploadTask, status?: UploadItemStatus): UploadItem {
	return {
		id: task.id,
		name: task.name,
		relativePath: task.relativePath,
		size: task.size,
		uploadedBytes: task.uploadedBytes,
		status: status ?? task.status,
		error: task.error,
		mode: task.mode,
		chunkSize: task.chunkSize,
		connectionId: task.connectionId,
		parentId: task.parentId,
		speed: 0,
		updatedAt: task.updatedAt,
	};
}

function normalizeFolderKey(path: string): string {
	return path
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/^\/|\/$/g, "");
}

function computeOverall(items: UploadItem[]): UploadOverall {
	let total = 0;
	let uploaded = 0;
	let speed = 0;
	let active = 0;
	let failed = 0;
	let completed = 0;
	for (const item of items) {
		if (item.status === "cancelled") {
			continue;
		}
		total += item.size;
		uploaded += Math.min(item.uploadedBytes, item.size);
		if (ACTIVE_STATUSES.has(item.status)) {
			active += 1;
			speed += item.speed;
		}
		if (
			item.status === "failed" ||
			item.status === "needs-file" ||
			item.status === "waiting"
		) {
			failed += 1;
		}
		if (item.status === "completed") {
			completed += 1;
		}
	}
	return {
		total,
		uploaded,
		progress: total > 0 ? (uploaded / total) * 100 : 0,
		speed,
		active,
		failed,
		completed,
	};
}

/**
 * 纯 TypeScript 前端上传引擎。
 * 负责任务队列状态机、并发调度、跨标签页租约锁、跨刷新恢复与分片传输。
 * 采用外部 Store 接口（subscribe + getSnapshot）供 React useSyncExternalStore 订阅。
 */
export class UploadController {
	private readonly api: UploadApiPort;
	private readonly fetchImpl: typeof globalThis.fetch;
	private readonly handleStore: UploadHandleStore;
	private readonly leaseStore: UploadLeaseStore;
	private readonly serverBaseUrlOption: string | (() => string);
	private readonly heartbeatIntervalMs: number;
	private readonly retryDelayBaseMs: number;
	private readonly pumpDelayMs: number;
	private readonly restorePumpDelayMs: number;
	private readonly now: () => number;
	private readonly onEvent?: (event: UploadControllerEvent) => void;

	private items: UploadItem[] = [];
	private enqueuing = false;
	private snapshot: UploadSnapshot = EMPTY_UPLOAD_SNAPSHOT;
	private maxConcurrentUploads: number;
	private disposed = false;

	private readonly listeners = new Set<() => void>();
	private readonly runtimes = new Map<string, Runtime>();
	private readonly activeIds = new Set<string>();
	private readonly cloudParts = new Map<string, CloudPart[]>();
	private readonly scheduledTimers = new Set<ReturnType<typeof setTimeout>>();
	private readonly pausePromises = new Map<string, Promise<void>>();
	private readonly resumePromises = new Map<string, Promise<void>>();
	private readonly releasePromises = new Map<string, Promise<void>>();

	constructor(options: UploadControllerOptions) {
		this.api = options.api;
		this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
		this.handleStore = options.handleStore ?? createNoopHandleStore();
		this.leaseStore = options.leaseStore ?? createMemoryLeaseStore();
		this.serverBaseUrlOption = options.serverBaseUrl;
		this.maxConcurrentUploads = Math.max(1, options.maxConcurrentUploads ?? 2);
		this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
		this.retryDelayBaseMs = options.retryDelayBaseMs ?? 600;
		this.pumpDelayMs = options.pumpDelayMs ?? 30;
		this.restorePumpDelayMs = options.restorePumpDelayMs ?? 300;
		this.now = options.now ?? (() => Date.now());
		this.onEvent = options.onEvent;
	}

	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	};

	getSnapshot = (): UploadSnapshot => {
		return this.snapshot;
	};

	private emit(event: UploadControllerEvent) {
		this.onEvent?.(event);
	}

	private commit() {
		this.snapshot = {
			items: this.items,
			enqueuing: this.enqueuing,
			overall: computeOverall(this.items),
		};
		for (const listener of this.listeners) {
			listener();
		}
	}

	private setItems(updater: (previous: UploadItem[]) => UploadItem[]) {
		this.items = updater(this.items);
		this.commit();
	}

	private setEnqueuing(value: boolean) {
		if (this.enqueuing === value) {
			return;
		}
		this.enqueuing = value;
		this.commit();
	}

	private patchItem(
		id: string,
		patch: Partial<UploadItem> | ((item: UploadItem) => Partial<UploadItem>),
	) {
		this.setItems((previous) =>
			previous.map((item) =>
				item.id === id
					? {
							...item,
							...(typeof patch === "function" ? patch(item) : patch),
						}
					: item,
			),
		);
	}

	private schedulePump(delayMs: number) {
		if (this.disposed) {
			return;
		}
		if (delayMs <= 0) {
			this.pump();
			return;
		}
		const timer = setTimeout(() => {
			this.scheduledTimers.delete(timer);
			if (!this.disposed) {
				this.pump();
			}
		}, delayMs);
		this.scheduledTimers.add(timer);
	}

	private getRuntime(id: string): Runtime {
		let runtime = this.runtimes.get(id);
		if (!runtime) {
			runtime = {
				abort: null,
				file: null,
				handle: null,
				paused: false,
				cancelled: false,
				leaseHeld: false,
				leaseId: this.leaseStore.get(id),
				heartbeat: null,
				lastBytes: 0,
				lastAt: 0,
				speed: 0,
				running: false,
			};
			this.runtimes.set(id, runtime);
		}
		return runtime;
	}

	private updateSpeed(id: string, uploadedBytes: number): number {
		const runtime = this.runtimes.get(id);
		if (!runtime) {
			return 0;
		}
		const now = this.now();
		if (runtime.lastAt === 0) {
			runtime.lastAt = now;
			runtime.lastBytes = uploadedBytes;
			return 0;
		}
		const elapsed = (now - runtime.lastAt) / 1000;
		if (elapsed < 0.5) {
			return runtime.speed;
		}
		const instant = Math.max(0, (uploadedBytes - runtime.lastBytes) / elapsed);
		runtime.speed =
			runtime.speed > 0 ? runtime.speed * 0.65 + instant * 0.35 : instant;
		runtime.lastAt = now;
		runtime.lastBytes = uploadedBytes;
		return runtime.speed;
	}

	private async releaseLease(id: string, targetRuntime?: Runtime) {
		const runtime = targetRuntime ?? this.runtimes.get(id);
		if (!runtime) {
			if (this.disposed) {
				this.leaseStore.set(id, null);
			}
			return;
		}
		if (runtime.heartbeat) {
			clearInterval(runtime.heartbeat);
			runtime.heartbeat = null;
		}
		const existing = this.releasePromises.get(id);
		if (existing) {
			await existing;
			return;
		}
		if (runtime.leaseHeld) {
			runtime.leaseHeld = false;
			let promise!: Promise<void>;
			promise = (async () => {
				try {
					await this.api.uploads.lease({
						id,
						action: "release",
						leaseId: runtime.leaseId ?? undefined,
					});
				} catch {
					// 租约会在服务端过期。
				} finally {
					runtime.leaseId = null;
					this.leaseStore.set(id, null);
					if (this.releasePromises.get(id) === promise) {
						this.releasePromises.delete(id);
					}
				}
			})();
			this.releasePromises.set(id, promise);
			await promise;
		} else if (runtime.cancelled || this.disposed) {
			runtime.leaseId = null;
			this.leaseStore.set(id, null);
		}
	}

	private finish(id: string, targetRuntime?: Runtime) {
		this.activeIds.delete(id);
		const runtime = targetRuntime ?? this.runtimes.get(id);
		if (!runtime) {
			return;
		}
		runtime.running = false;
		runtime.abort = null;
		if (!this.items.some((item) => item.id === id)) {
			this.runtimes.delete(id);
		}
	}

	private resolveServerBaseUrl(): string {
		const raw =
			typeof this.serverBaseUrlOption === "function"
				? this.serverBaseUrlOption()
				: this.serverBaseUrlOption;
		return raw.replace(/\/+$/, "");
	}

	private dataUrl(path: string): string {
		return `${this.resolveServerBaseUrl()}${path.startsWith("/") ? path : `/${path}`}`;
	}

	private async uploadLocalChunks({
		id,
		file,
		chunkSize,
		offset,
		runtime,
		signal,
		onProgress,
	}: {
		id: string;
		file: File;
		chunkSize: number;
		offset: number;
		runtime: Runtime;
		signal: AbortSignal;
		onProgress: (uploadedBytes: number) => void;
	}): Promise<number> {
		let current = offset;
		let attempt = 0;
		let recoveries = 0;
		while (current < file.size) {
			if (signal.aborted) {
				throw new DOMException("aborted", "AbortError");
			}
			const end = Math.min(current + chunkSize, file.size);
			const chunk = file.slice(current, end);
			try {
				const response = await this.fetchImpl(
					this.dataUrl(`/data/uploads/${id}/chunks?offset=${current}`),
					{
						method: "POST",
						body: chunk,
						credentials: "include",
						headers: {
							"Content-Type": "application/octet-stream",
							// 租约标识随每个分片发出：服务端据此判定唯一写入者。
							...(runtime.leaseId
								? { [UPLOAD_LEASE_HEADER]: runtime.leaseId }
								: {}),
						},
						signal,
					},
				);
				if (!response.ok) {
					// 已知码带上服务端给的可读原因；非 JSON、结构不符或码未知时退回响应原文。
					const raw = await response.text().catch(() => "");
					const body = parseUploadErrorBody(raw);
					throw new UploadRequestError(
						body?.code ?? null,
						body?.message ?? (raw || `分片上传失败（${response.status}）`),
					);
				}
				const payload = (await response.json()) as {
					uploadedBytes: number;
					completed: boolean;
				};
				current = payload.uploadedBytes;
				onProgress(current);
				attempt = 0;
			} catch (error) {
				if (signal.aborted) {
					throw new DOMException("aborted", "AbortError");
				}
				const code = error instanceof UploadRequestError ? error.code : null;
				if (code && recoveries < MAX_PART_RECOVERIES) {
					const next = await this.recoverPartWrite({
						id,
						code,
						runtime,
						signal,
						onProgress,
					});
					if (next !== null) {
						recoveries += 1;
						current = next;
						attempt = 0;
						continue;
					}
				}
				attempt += 1;
				if (attempt >= 3) {
					throw error;
				}
				if (this.retryDelayBaseMs > 0) {
					await new Promise((resolve) =>
						setTimeout(resolve, this.retryDelayBaseMs * attempt),
					);
				}
			}
		}
		return current;
	}

	/** 租约被接管：清掉本地租约并把任务置为等待，不再发送分片。 */
	private markWaiting(id: string, runtime: Runtime) {
		runtime.paused = true;
		runtime.leaseHeld = false;
		runtime.leaseId = null;
		this.leaseStore.set(id, null);
		if (!runtime.cancelled && !this.disposed) {
			this.patchItem(id, {
				status: "waiting",
				error: LEASE_WAITING_MESSAGE,
				speed: 0,
			});
		}
	}

	/**
	 * 服务端按错误码拒绝分片后的三条恢复路径；返回对齐后的游标。
	 * 返回 null 表示这次恢复不了，交给上层按普通失败/退避处理。
	 */
	private async recoverPartWrite(
		input: PartRecoveryContext & { code: UploadErrorCode },
	): Promise<number | null> {
		const { id, code, runtime, signal, onProgress } = input;
		switch (code) {
			case "lease_lost":
				return this.reacquireLease({ id, runtime, signal, onProgress });
			case "offset_conflict":
				return this.alignWithServer({ id, signal, onProgress });
			case "temp_missing":
				// 服务端已把进度与账本归零，客户端从 0 重新发送即可。
				onProgress(0);
				return 0;
			default:
				return null;
		}
	}

	/** 租约失效：重新取租约，接管后先对齐服务端进度，再重发分片。 */
	private async reacquireLease({
		id,
		runtime,
		signal,
		onProgress,
	}: PartRecoveryContext): Promise<number | null> {
		const lease = await this.api.uploads.lease({
			id,
			action: "acquire",
			leaseId: runtime.leaseId ?? undefined,
		});
		if (!lease.held || !lease.leaseId) {
			// 另一个标签页正持有有效租约：停止写入，交给用户决定是否接管。
			this.markWaiting(id, runtime);
			throw new UploadWaitingError(LEASE_WAITING_MESSAGE);
		}
		runtime.leaseHeld = true;
		runtime.leaseId = lease.leaseId;
		this.leaseStore.set(id, lease.leaseId);
		if (signal.aborted) {
			return null;
		}
		const task = await this.fetchTask(id);
		const aligned = task
			? Math.max(0, Math.min(task.size, task.uploadedBytes))
			: (lease.uploadedBytes ?? null);
		if (aligned === null) {
			return null;
		}
		onProgress(aligned);
		return aligned;
	}

	/** 偏移错位：拉一次任务，把游标对齐到服务端真实进度。 */
	private async alignWithServer({
		id,
		signal,
		onProgress,
	}: Pick<PartRecoveryContext, "id" | "signal" | "onProgress">): Promise<
		number | null
	> {
		const task = await this.fetchTask(id);
		if (!task || signal.aborted) {
			return null;
		}
		const aligned = Math.max(0, Math.min(task.size, task.uploadedBytes));
		onProgress(aligned);
		return aligned;
	}

	private async fetchTask(id: string): Promise<UploadTask | null> {
		try {
			const result = await this.api.uploads.get({ id });
			return result.task ?? null;
		} catch {
			return null;
		}
	}

	private async uploadCloudChunks({
		id,
		file,
		chunkSize,
		offset,
		runtime,
		signal,
		onProgress,
	}: {
		id: string;
		file: File;
		chunkSize: number;
		offset: number;
		runtime: Runtime;
		signal: AbortSignal;
		onProgress: (uploadedBytes: number) => void;
	}): Promise<number> {
		let current = offset;
		const parts: CloudPart[] = this.cloudParts.get(id) ?? [];
		while (current < file.size) {
			if (signal.aborted) {
				throw new DOMException("aborted", "AbortError");
			}
			const partNumber = Math.floor(current / chunkSize) + 1;
			const end = Math.min(current + chunkSize, file.size);
			if (!runtime.leaseId) {
				throw new Error("缺少上传租约，无法获取分片签名地址");
			}
			// 云端直传不经过数据面，租约只能随签名请求一起校验。
			const presigned = await this.api.uploads.presign({
				id,
				partNumbers: [partNumber],
				leaseId: runtime.leaseId,
			});
			const target = presigned.parts.find(
				(part) => part.partNumber === partNumber,
			);
			if (!target) {
				throw new Error("未能获取分片签名地址");
			}
			const chunk = file.slice(current, end);
			const response = await this.fetchImpl(target.url, {
				method: "PUT",
				body: chunk,
				signal,
			});
			if (!response.ok) {
				throw new Error(`云存储分片上传失败（${response.status}）`);
			}
			const etag = (
				response.headers.get("ETag") ?? `"${partNumber}"`
			).replaceAll('"', "");
			const existingIndex = parts.findIndex(
				(part) => part.partNumber === partNumber,
			);
			if (existingIndex >= 0) {
				parts[existingIndex] = { partNumber, etag };
			} else {
				parts.push({ partNumber, etag });
			}
			this.cloudParts.set(id, parts);
			current = end;
			onProgress(current);
		}
		this.cloudParts.set(id, parts);
		return current;
	}

	private async runTask(id: string) {
		const item = this.items.find((entry) => entry.id === id);
		if (!item) {
			return;
		}
		const runtime = this.getRuntime(id);
		if (
			runtime.running ||
			runtime.paused ||
			runtime.cancelled ||
			this.pausePromises.has(id) ||
			this.resumePromises.has(id)
		) {
			return;
		}
		if (!runtime.file) {
			this.patchItem(id, {
				status: "needs-file",
				error: "请重新选择原文件后继续",
			});
			return;
		}

		const file = runtime.file;
		const abort = new AbortController();
		runtime.abort = abort;
		runtime.paused = false;
		runtime.running = true;
		this.activeIds.add(id);
		this.patchItem(id, { status: "uploading", error: null });

		try {
			const desiredLeaseId =
				runtime.leaseId ??
				this.leaseStore.get(id) ??
				(typeof crypto !== "undefined" &&
				typeof crypto.randomUUID === "function"
					? crypto.randomUUID()
					: `lease-${this.now()}-${Math.random().toString(36).slice(2, 10)}`);
			runtime.leaseId = desiredLeaseId;
			this.leaseStore.set(id, desiredLeaseId);
			const lease = await this.api.uploads.lease({
				id,
				action: "acquire",
				leaseId: desiredLeaseId,
			});
			if (
				abort.signal.aborted ||
				runtime.paused ||
				runtime.cancelled ||
				this.disposed
			) {
				if (lease.held) {
					runtime.leaseHeld = true;
					runtime.leaseId = lease.leaseId ?? desiredLeaseId;
					if (!runtime.cancelled && !this.disposed) {
						this.leaseStore.set(id, runtime.leaseId);
					} else {
						this.leaseStore.set(id, null);
					}
				} else {
					runtime.leaseId = null;
					this.leaseStore.set(id, null);
				}
				return;
			}
			if (!lease.held) {
				runtime.leaseId = null;
				this.leaseStore.set(id, null);
				this.patchItem(id, {
					status: "waiting",
					error: LEASE_WAITING_MESSAGE,
				});
				return;
			}
			runtime.leaseHeld = true;
			runtime.leaseId = lease.leaseId ?? desiredLeaseId;
			this.leaseStore.set(id, runtime.leaseId);
			runtime.heartbeat = setInterval(() => {
				void this.api.uploads
					.lease({
						id,
						action: "heartbeat",
						leaseId: runtime.leaseId ?? undefined,
					})
					.then((result) => {
						if (!result.held) {
							// 租约已被另一个标签页接管：本标签页立刻停手，不再发送分片。
							this.markWaiting(id, runtime);
							runtime.abort?.abort();
						}
					})
					.catch(() => undefined);
			}, this.heartbeatIntervalMs);

			let offset =
				item.mode === "cloud"
					? item.uploadedBytes
					: (lease.uploadedBytes ?? item.uploadedBytes);
			this.patchItem(id, { uploadedBytes: offset });
			this.updateSpeed(id, offset);

			if (item.mode === "local") {
				offset = await this.uploadLocalChunks({
					id,
					file,
					chunkSize: item.chunkSize,
					offset,
					runtime,
					signal: abort.signal,
					onProgress: (uploadedBytes) => {
						if (abort.signal.aborted || runtime.paused || runtime.cancelled) {
							return;
						}
						const currentSpeed = this.updateSpeed(id, uploadedBytes);
						this.patchItem(id, {
							uploadedBytes,
							speed: currentSpeed,
							status: "uploading",
						});
					},
				});
				if (abort.signal.aborted) {
					return;
				}
				const result = await this.api.uploads.complete({
					id,
					leaseId: runtime.leaseId ?? undefined,
				});
				this.patchItem(id, {
					status: "completed",
					uploadedBytes: item.size,
					speed: 0,
					error: null,
				});
				runtime.file = null;
				runtime.handle = null;
				await this.handleStore.remove(id);
				this.emit({
					type: "completed",
					taskId: id,
					name: result.node.name,
				});
			} else {
				offset = await this.uploadCloudChunks({
					id,
					file,
					chunkSize: item.chunkSize,
					offset,
					runtime,
					signal: abort.signal,
					onProgress: (uploadedBytes) => {
						if (abort.signal.aborted || runtime.paused || runtime.cancelled) {
							return;
						}
						const currentSpeed = this.updateSpeed(id, uploadedBytes);
						this.patchItem(id, {
							uploadedBytes,
							speed: currentSpeed,
							status: "uploading",
						});
					},
				});
				if (abort.signal.aborted) {
					return;
				}
				const result = await this.api.uploads.completeCloud({
					id,
					leaseId: runtime.leaseId ?? undefined,
					parts: this.cloudParts.get(id) ?? [],
				});
				this.cloudParts.delete(id);
				this.patchItem(id, {
					status: "completed",
					uploadedBytes: item.size,
					speed: 0,
					error: null,
				});
				runtime.file = null;
				runtime.handle = null;
				await this.handleStore.remove(id);
				this.emit({
					type: "completed",
					taskId: id,
					name: result.node.name,
				});
			}
		} catch (error) {
			if (abort.signal.aborted || error instanceof UploadWaitingError) {
				return;
			}
			const message = formatError(error);
			const code = readUploadErrorCode(error);
			if (code === "temp_missing") {
				// 服务端已把进度归零（云端还会换新会话）：本地进度与云端分片清单一并作废，
				// 下一次 resume 从 0 重传，不再拿死会话重试。
				this.cloudParts.delete(id);
			}
			this.patchItem(id, {
				status: "failed",
				error: message,
				speed: 0,
				...(code === "temp_missing" ? { uploadedBytes: 0 } : {}),
			});
			if (code === "quota_exceeded") {
				// 配额超限不是普通失败：用量已变化，交给 provider 刷新用量并提示。
				this.emit({ type: "quota-exceeded", message });
			} else {
				this.emit({
					type: "failed",
					taskId: id,
					name: item.name,
					message,
				});
			}
		} finally {
			await this.releaseLease(id, runtime);
			this.finish(id, runtime);
			if (!this.disposed) {
				this.pump();
			}
		}
	}

	pump() {
		const max = Math.max(1, this.maxConcurrentUploads);
		for (const item of this.items) {
			if (this.activeIds.size >= max) {
				break;
			}
			if (this.activeIds.has(item.id)) {
				continue;
			}
			if (item.status !== "queued" && item.status !== "resuming") {
				continue;
			}
			const runtime = this.getRuntime(item.id);
			if (
				runtime.running ||
				runtime.paused ||
				runtime.cancelled ||
				this.pausePromises.has(item.id) ||
				this.resumePromises.has(item.id)
			) {
				continue;
			}
			void this.runTask(item.id);
		}
	}

	async restore(options?: { isCancelled?: () => boolean }) {
		const isCancelled = () =>
			this.disposed || Boolean(options?.isCancelled?.());
		try {
			const [list, settings] = await Promise.all([
				this.api.uploads.list(),
				this.api.settings.get().catch(() => null),
			]);
			if (isCancelled()) {
				return;
			}
			if (settings?.quota.maxConcurrentUploads) {
				this.maxConcurrentUploads = Math.max(
					1,
					settings.quota.maxConcurrentUploads,
				);
			}
			const restored: UploadItem[] = [];
			for (const task of list.items) {
				const runtime = this.getRuntime(task.id);
				const handle = await this.handleStore.load(task.id);
				let file: File | null = null;
				if (handle) {
					runtime.handle = handle;
					if (await this.handleStore.ensureReadPermission(handle)) {
						try {
							file = await handle.getFile();
						} catch {
							file = null;
						}
					}
				}
				runtime.file = file;
				let status: UploadItemStatus = task.status;
				if (task.status === "paused") {
					status = "paused";
				} else if (task.status === "failed") {
					status = "failed";
				} else if (!file) {
					status = "needs-file";
				} else {
					status = "queued";
				}
				restored.push({ ...toItem(task, status), speed: 0 });
			}
			if (isCancelled()) {
				return;
			}
			if (restored.length > 0) {
				this.setItems((previous) => {
					const known = new Set(previous.map((item) => item.id));
					return [
						...previous.filter(
							(item) =>
								item.status !== "completed" && item.status !== "cancelled",
						),
						...restored.filter((item) => !known.has(item.id)),
					];
				});
				this.schedulePump(this.restorePumpDelayMs);
			}
		} catch {
			// 后端未就绪时静默失败，用户仍可新发起上传。
		}
	}

	releaseBeacon() {
		for (const runtime of this.runtimes.values()) {
			runtime.paused = true;
			runtime.abort?.abort();
			if (runtime.heartbeat) {
				clearInterval(runtime.heartbeat);
				runtime.heartbeat = null;
			}
		}
		for (const [id, runtime] of this.runtimes) {
			if (!runtime.leaseHeld) {
				continue;
			}
			runtime.leaseHeld = false;
			try {
				void this.fetchImpl(
					`${this.resolveServerBaseUrl()}/rpc/uploads/lease`,
					{
						method: "POST",
						keepalive: true,
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							json: { id, action: "release", leaseId: runtime.leaseId },
						}),
					},
				).catch(() => undefined);
			} catch {
				// 租约会在服务端自动过期。
			}
		}
	}

	dispose() {
		this.disposed = true;
		for (const timer of this.scheduledTimers) {
			clearTimeout(timer);
		}
		this.scheduledTimers.clear();
		this.releaseBeacon();
	}

	private async ensureFolder(
		path: string,
		rootParentId: string | null,
		cache: Map<string, string | null>,
	): Promise<string | null> {
		const normalized = normalizeFolderKey(path);
		if (!normalized) {
			return rootParentId;
		}
		if (cache.has(normalized)) {
			return cache.get(normalized) ?? rootParentId;
		}
		const parts = normalized.split("/");
		let parentId = rootParentId;
		let current = "";
		for (const part of parts) {
			current = current ? `${current}/${part}` : part;
			if (cache.has(current)) {
				parentId = cache.get(current) ?? parentId;
				continue;
			}
			try {
				const created = await this.api.files.createFolder({
					parentId,
					name: part,
				});
				cache.set(current, created.node.id);
				parentId = created.node.id;
			} catch {
				const listing = await this.api.files
					.list({ parentId, limit: 200 })
					.catch(() => null);
				const existing = listing?.items.find(
					(node) =>
						node.type === "folder" &&
						node.name.toLocaleLowerCase() === part.toLocaleLowerCase(),
				);
				if (existing) {
					cache.set(current, existing.id);
					parentId = existing.id;
				} else {
					cache.set(current, parentId);
				}
			}
		}
		return parentId;
	}

	async enqueueSelection(
		selection: DirectorySelection,
		options: { parentId: string | null; conflict: ConflictPolicy },
	) {
		if (selection.files.length === 0 && selection.folders.length === 0) {
			return;
		}
		const rootParentId = options.parentId;
		const policy = options.conflict;
		this.setEnqueuing(true);
		const cache = new Map<string, string | null>([["", rootParentId]]);
		try {
			const folders = [...new Set(selection.folders.map(normalizeFolderKey))]
				.filter(Boolean)
				.sort((a, b) => a.split("/").length - b.split("/").length);
			for (const folder of folders) {
				await this.ensureFolder(folder, rootParentId, cache);
			}

			const newItems: UploadItem[] = [];
			let skipped = 0;
			let conflicts = 0;

			for (const entry of selection.files) {
				const normalized = normalizeFolderKey(entry.path);
				const segments = normalized.split("/");
				const name = segments.pop() ?? entry.file.name;
				const dir = segments.join("/");
				await this.ensureFolder(dir, rootParentId, cache);

				try {
					const result = await this.api.uploads.create({
						// 相对路径由服务端按 rootParentId 重建目录层级，避免与前端预建目录重复。
						parentId: rootParentId,
						name,
						size: entry.file.size,
						mimeType: entry.file.type || undefined,
						relativePath: entry.path,
						conflict: policy,
					});
					if (result.skipped) {
						skipped += 1;
						continue;
					}
					if (!result.task) {
						conflicts += 1;
						continue;
					}
					const runtime = this.getRuntime(result.task.id);
					runtime.file = entry.file;
					runtime.handle = entry.handle ?? null;
					runtime.lastAt = 0;
					runtime.lastBytes = result.task.uploadedBytes;
					runtime.speed = 0;
					if (entry.handle) {
						await this.handleStore.save(result.task.id, entry.handle);
					}
					newItems.push(toItem(result.task, "queued"));
				} catch (error) {
					const message = formatError(error);
					if (readUploadErrorCode(error) === "quota_exceeded") {
						this.emit({ type: "quota-exceeded", message });
						break;
					}
					this.emit({ type: "create-failed", name, message });
				}
			}

			if (newItems.length > 0) {
				this.setItems((previous) => [...previous, ...newItems]);
				this.emit({ type: "enqueued", count: newItems.length });
				this.schedulePump(this.pumpDelayMs);
			}
			if (skipped > 0) {
				this.emit({ type: "skipped", count: skipped });
			}
			if (conflicts > 0) {
				this.emit({ type: "conflicts", count: conflicts });
			}
		} finally {
			this.setEnqueuing(false);
		}
	}

	async pause(id: string) {
		const item = this.items.find((entry) => entry.id === id);
		if (!item || item.status === "completed" || item.status === "cancelled") {
			return;
		}
		const runtime = this.getRuntime(id);
		if (runtime.cancelled) {
			return;
		}
		runtime.paused = true;
		runtime.abort?.abort();
		if (runtime.heartbeat) {
			clearInterval(runtime.heartbeat);
			runtime.heartbeat = null;
		}
		this.activeIds.delete(id);

		const existing = this.pausePromises.get(id);
		if (existing) {
			return existing;
		}

		const pendingResume = this.resumePromises.get(id);
		let promise!: Promise<void>;
		promise = (async () => {
			try {
				if (pendingResume) {
					await pendingResume;
				}
				await this.releaseLease(id);
				if (this.disposed || runtime.cancelled) {
					return;
				}
				await this.api.uploads.pause({ id });
				const current = this.items.find((entry) => entry.id === id);
				if (
					!this.disposed &&
					runtime.paused &&
					!runtime.cancelled &&
					current &&
					current.status !== "completed" &&
					current.status !== "cancelled"
				) {
					this.patchItem(id, { status: "paused", speed: 0 });
				}
			} catch (error) {
				if (runtime.paused && !runtime.cancelled && !this.disposed) {
					this.emit({ type: "error", message: formatError(error) });
				}
			} finally {
				if (this.pausePromises.get(id) === promise) {
					this.pausePromises.delete(id);
				}
			}
		})();

		this.pausePromises.set(id, promise);
		return promise;
	}

	async resume(id: string) {
		const item = this.items.find((entry) => entry.id === id);
		if (!item || item.status === "completed" || item.status === "cancelled") {
			return;
		}
		const runtime = this.getRuntime(id);
		if (runtime.cancelled) {
			return;
		}
		runtime.paused = false;

		const pendingPause = this.pausePromises.get(id);
		if (pendingPause) {
			await pendingPause;
		}

		const currentAfterPause = this.items.find((entry) => entry.id === id);
		if (
			this.disposed ||
			runtime.paused ||
			runtime.cancelled ||
			!currentAfterPause ||
			currentAfterPause.status === "completed" ||
			currentAfterPause.status === "cancelled"
		) {
			return;
		}

		const existingResume = this.resumePromises.get(id);
		if (existingResume) {
			return existingResume;
		}

		let promise!: Promise<void>;
		promise = (async () => {
			try {
				if (!runtime.file && runtime.handle) {
					const granted = await this.handleStore.ensureReadPermission(
						runtime.handle,
					);
					if (granted) {
						try {
							runtime.file = await runtime.handle.getFile();
						} catch {
							runtime.file = null;
						}
					}
				}
				const currentAfterFile = this.items.find((entry) => entry.id === id);
				if (
					this.disposed ||
					runtime.paused ||
					runtime.cancelled ||
					!currentAfterFile ||
					currentAfterFile.status === "completed" ||
					currentAfterFile.status === "cancelled"
				) {
					return;
				}
				if (!runtime.file) {
					this.patchItem(id, {
						status: "needs-file",
						error: "请重新选择原文件后继续",
					});
					return;
				}
				runtime.lastAt = 0;
				await this.api.uploads.resume({ id });
				const currentAfterResume = this.items.find((entry) => entry.id === id);
				if (
					this.disposed ||
					runtime.paused ||
					runtime.cancelled ||
					!currentAfterResume ||
					currentAfterResume.status === "completed" ||
					currentAfterResume.status === "cancelled"
				) {
					return;
				}
				this.patchItem(id, { status: "queued", error: null });
				if (this.resumePromises.get(id) === promise) {
					this.resumePromises.delete(id);
				}
				this.schedulePump(this.pumpDelayMs);
			} catch (error) {
				if (!runtime.paused && !runtime.cancelled && !this.disposed) {
					this.emit({ type: "error", message: formatError(error) });
				}
			} finally {
				if (this.resumePromises.get(id) === promise) {
					this.resumePromises.delete(id);
				}
			}
		})();

		this.resumePromises.set(id, promise);
		return promise;
	}

	async cancel(id: string) {
		const runtime = this.getRuntime(id);
		runtime.paused = true;
		runtime.cancelled = true;
		runtime.abort?.abort();
		if (runtime.heartbeat) {
			clearInterval(runtime.heartbeat);
			runtime.heartbeat = null;
		}
		this.activeIds.delete(id);
		await Promise.allSettled([
			this.pausePromises.get(id),
			this.resumePromises.get(id),
		]);
		try {
			// 先带租约取消：服务端拒绝旧标签页停掉别人正在写入的上传。
			await this.api.uploads.cancel(
				runtime.leaseId ? { id, leaseId: runtime.leaseId } : { id },
			);
		} catch {
			// 任务可能已结束，或租约已经不在本页面。
		}
		await this.releaseLease(id, runtime);
		this.leaseStore.set(id, null);
		await this.handleStore.remove(id);
		this.cloudParts.delete(id);
		this.setItems((previous) => previous.filter((item) => item.id !== id));
		this.runtimes.delete(id);
		this.emit({ type: "cancelled", taskId: id });
	}

	async pauseAll() {
		const targets = this.items.filter(
			(item) =>
				["queued", "uploading", "resuming"].includes(item.status) ||
				this.resumePromises.has(item.id),
		);
		await Promise.all(targets.map((item) => this.pause(item.id)));
	}

	async resumeAll() {
		const targets = this.items.filter(
			(item) =>
				item.status === "paused" ||
				item.status === "failed" ||
				Boolean(this.runtimes.get(item.id)?.paused) ||
				this.pausePromises.has(item.id),
		);
		await Promise.all(targets.map((item) => this.resume(item.id)));
	}

	async cancelAll() {
		const targets = this.items.filter((item) => item.status !== "completed");
		await Promise.all(targets.map((item) => this.cancel(item.id)));
	}

	clearFinished() {
		for (const item of this.items) {
			if (item.status === "completed" || item.status === "cancelled") {
				const runtime = this.runtimes.get(item.id);
				if (runtime && !runtime.running && !runtime.leaseHeld) {
					this.runtimes.delete(item.id);
				}
			}
		}
		this.setItems((previous) =>
			previous.filter(
				(item) => item.status !== "completed" && item.status !== "cancelled",
			),
		);
	}

	async replaceFile(id: string, file: File) {
		const item = this.items.find((entry) => entry.id === id);
		if (!item || item.status === "completed" || item.status === "cancelled") {
			return;
		}
		const runtime = this.getRuntime(id);
		if (runtime.cancelled) {
			return;
		}
		runtime.paused = false;
		runtime.file = file;
		runtime.lastAt = 0;
		runtime.speed = 0;

		const pendingPause = this.pausePromises.get(id);
		if (pendingPause) {
			await pendingPause;
		}
		const pendingResume = this.resumePromises.get(id);
		if (pendingResume) {
			await pendingResume;
		}

		const currentAfterPending = this.items.find((entry) => entry.id === id);
		if (
			this.disposed ||
			runtime.paused ||
			runtime.cancelled ||
			!currentAfterPending ||
			currentAfterPending.status === "completed" ||
			currentAfterPending.status === "cancelled"
		) {
			return;
		}

		let promise!: Promise<void>;
		promise = (async () => {
			try {
				try {
					await this.api.uploads.resume({ id });
				} catch {
					// 部分后端在恢复时不需要显式 resume。
				}
				const currentAfterResume = this.items.find((entry) => entry.id === id);
				if (
					this.disposed ||
					runtime.paused ||
					runtime.cancelled ||
					!currentAfterResume ||
					currentAfterResume.status === "completed" ||
					currentAfterResume.status === "cancelled"
				) {
					return;
				}
				this.patchItem(id, { status: "queued", error: null, speed: 0 });
				if (this.resumePromises.get(id) === promise) {
					this.resumePromises.delete(id);
				}
				this.schedulePump(this.pumpDelayMs);
			} finally {
				if (this.resumePromises.get(id) === promise) {
					this.resumePromises.delete(id);
				}
			}
		})();

		this.resumePromises.set(id, promise);
		return promise;
	}
}
