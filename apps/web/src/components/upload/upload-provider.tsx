"use client";

import { useQueryClient } from "@tanstack/react-query";
import {
	createContext,
	use,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";

import { api, dataUrl, errorMessage, serverBaseUrl } from "@/lib/api";
import type { UploadTask } from "@/lib/api-types";
import { baseNameOf } from "@/lib/format";
import {
	type DirectorySelection,
	ensureReadPermission,
	type FsFileHandle,
} from "@/lib/fs-access";
import {
	loadUploadHandle,
	removeUploadHandle,
	saveUploadHandle,
} from "@/lib/upload-idb";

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

type Runtime = {
	abort: AbortController | null;
	file: File | null;
	handle: FsFileHandle | null;
	paused: boolean;
	leaseHeld: boolean;
	leaseId: string | null;
	heartbeat: ReturnType<typeof setInterval> | null;
	lastBytes: number;
	lastAt: number;
	speed: number;
	running: boolean;
};

const LEASE_STORAGE_PREFIX = "cloudstorage:upload-lease:v1:";

function readStoredLease(id: string): string | null {
	try {
		return window.sessionStorage.getItem(`${LEASE_STORAGE_PREFIX}${id}`);
	} catch {
		return null;
	}
}

function storeLease(id: string, leaseId: string | null | undefined) {
	try {
		const key = `${LEASE_STORAGE_PREFIX}${id}`;
		if (leaseId) {
			window.sessionStorage.setItem(key, leaseId);
		} else {
			window.sessionStorage.removeItem(key);
		}
	} catch {
		// 会话存储不可用时仍可通过租约过期恢复。
	}
}

type ConflictPolicy = "keepBoth" | "overwrite" | "skip";

type UploadContextValue = {
	items: UploadItem[];
	overall: {
		total: number;
		uploaded: number;
		progress: number;
		speed: number;
		active: number;
		failed: number;
		completed: number;
	};
	dialogOpen: boolean;
	openDialog: (parentId?: string | null, name?: string) => void;
	closeDialog: () => void;
	enqueuing: boolean;
	conflict: ConflictPolicy;
	setConflict: (policy: ConflictPolicy) => void;
	dialogTarget: { parentId: string | null; name: string };
	defaultTarget: { parentId: string | null; name: string };
	setDefaultTarget: (parentId: string | null, name: string) => void;
	enqueueSelection: (
		selection: DirectorySelection,
		options?: { parentId?: string | null; conflict?: ConflictPolicy },
	) => Promise<void>;
	pause: (id: string) => Promise<void>;
	resume: (id: string) => Promise<void>;
	cancel: (id: string) => Promise<void>;
	pauseAll: () => Promise<void>;
	resumeAll: () => Promise<void>;
	cancelAll: () => Promise<void>;
	clearFinished: () => void;
	replaceFile: (id: string, file: File) => Promise<void>;
};

const UploadContext = createContext<UploadContextValue | null>(null);

const ACTIVE_STATUSES = new Set<UploadItemStatus>([
	"queued",
	"uploading",
	"resuming",
	"processing",
]);

const cloudPartsRef = {
	current: new Map<string, { partNumber: number; etag: string }[]>(),
};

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

function normalizeFolderKey(path: string) {
	return path
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/^\/|\/$/g, "");
}

export function UploadProvider({ children }: { children: React.ReactNode }) {
	const queryClient = useQueryClient();
	const [items, setItems] = useState<UploadItem[]>([]);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [enqueuing, setEnqueuing] = useState(false);
	const [conflict, setConflict] = useState<ConflictPolicy>("keepBoth");
	const [dialogTargetState, setDialogTargetState] = useState<{
		parentId: string | null;
		name: string;
	}>({ parentId: null, name: "根目录" });
	const [defaultTarget, setDefaultTargetState] = useState<{
		parentId: string | null;
		name: string;
	}>({ parentId: null, name: "根目录" });

	const itemsRef = useRef(items);
	const runtimes = useRef(new Map<string, Runtime>());
	const activeIds = useRef(new Set<string>());
	const concurrency = useRef(2);
	const defaultTargetRef = useRef(defaultTarget);
	const conflictRef = useRef(conflict);
	const dialogTarget = useRef<{ parentId: string | null; name: string }>({
		parentId: null,
		name: "根目录",
	});

	useEffect(() => {
		itemsRef.current = items;
	}, [items]);

	useEffect(() => {
		defaultTargetRef.current = defaultTarget;
	}, [defaultTarget]);

	useEffect(() => {
		conflictRef.current = conflict;
	}, [conflict]);

	const patchItem = useCallback(
		(
			id: string,
			patch: Partial<UploadItem> | ((item: UploadItem) => Partial<UploadItem>),
		) => {
			setItems((previous) =>
				previous.map((item) =>
					item.id === id
						? {
								...item,
								...(typeof patch === "function" ? patch(item) : patch),
							}
						: item,
				),
			);
		},
		[],
	);

	const invalidateFiles = useCallback(() => {
		void queryClient.invalidateQueries({ queryKey: ["files"] });
		void queryClient.invalidateQueries({ queryKey: ["storage", "usage"] });
		void queryClient.invalidateQueries({ queryKey: ["recent"] });
		void queryClient.invalidateQueries({ queryKey: ["favorites"] });
	}, [queryClient]);

	const getRuntime = useCallback((id: string) => {
		let runtime = runtimes.current.get(id);
		if (!runtime) {
			runtime = {
				abort: null,
				file: null,
				handle: null,
				paused: false,
				leaseHeld: false,
				leaseId: readStoredLease(id),
				heartbeat: null,
				lastBytes: 0,
				lastAt: 0,
				speed: 0,
				running: false,
			};
			runtimes.current.set(id, runtime);
		}
		return runtime;
	}, []);

	const updateSpeed = useCallback(
		(id: string, uploadedBytes: number) => {
			const runtime = getRuntime(id);
			const now = Date.now();
			if (runtime.lastAt === 0) {
				runtime.lastAt = now;
				runtime.lastBytes = uploadedBytes;
				return 0;
			}
			const elapsed = (now - runtime.lastAt) / 1000;
			if (elapsed < 0.5) {
				return runtime.speed;
			}
			const instant = Math.max(
				0,
				(uploadedBytes - runtime.lastBytes) / elapsed,
			);
			runtime.speed =
				runtime.speed > 0 ? runtime.speed * 0.65 + instant * 0.35 : instant;
			runtime.lastAt = now;
			runtime.lastBytes = uploadedBytes;
			return runtime.speed;
		},
		[getRuntime],
	);

	const releaseLease = useCallback(
		async (id: string) => {
			const runtime = getRuntime(id);
			if (runtime.heartbeat) {
				clearInterval(runtime.heartbeat);
				runtime.heartbeat = null;
			}
			if (runtime.leaseHeld) {
				runtime.leaseHeld = false;
				try {
					await api.uploads.lease({
						id,
						action: "release",
						leaseId: runtime.leaseId ?? undefined,
					});
				} catch {
					// 租约会在服务端过期。
				}
				runtime.leaseId = null;
				storeLease(id, null);
			}
		},
		[getRuntime],
	);

	const finish = useCallback(
		(id: string) => {
			activeIds.current.delete(id);
			const runtime = getRuntime(id);
			runtime.running = false;
			runtime.abort = null;
		},
		[getRuntime],
	);

	const pumpRef = useRef<() => void>(() => {});

	const runTask = useCallback(
		async (id: string) => {
			const item = itemsRef.current.find((entry) => entry.id === id);
			if (!item) {
				return;
			}
			const runtime = getRuntime(id);
			if (runtime.running) {
				return;
			}
			if (!runtime.file) {
				patchItem(id, {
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
			activeIds.current.add(id);
			patchItem(id, { status: "uploading", error: null });

			try {
				const lease = await api.uploads.lease({
					id,
					action: "acquire",
					leaseId: runtime.leaseId ?? readStoredLease(id) ?? undefined,
				});
				if (!lease.held) {
					patchItem(id, {
						status: "waiting",
						error: "另一个标签页正在上传此文件",
					});
					finish(id);
					return;
				}
				runtime.leaseHeld = true;
				runtime.leaseId = lease.leaseId ?? null;
				storeLease(id, runtime.leaseId);
				runtime.heartbeat = setInterval(() => {
					void api.uploads
						.lease({
							id,
							action: "heartbeat",
							leaseId: runtime.leaseId ?? undefined,
						})
						.then((result) => {
							if (!result.held) {
								runtime.paused = true;
								runtime.abort?.abort();
							}
						})
						.catch(() => undefined);
				}, 30_000);

				let offset =
					item.mode === "cloud"
						? item.uploadedBytes
						: (lease.uploadedBytes ?? item.uploadedBytes);
				patchItem(id, { uploadedBytes: offset });
				updateSpeed(id, offset);

				if (item.mode === "local") {
					offset = await uploadLocalChunks({
						id,
						file,
						chunkSize: item.chunkSize,
						offset,
						signal: abort.signal,
						onProgress: (uploadedBytes) => {
							const currentSpeed = updateSpeed(id, uploadedBytes);
							patchItem(id, {
								uploadedBytes,
								speed: currentSpeed,
								status: "uploading",
							});
						},
					});
					if (abort.signal.aborted) {
						return;
					}
					const result = await api.uploads.complete({ id });
					patchItem(id, {
						status: "completed",
						uploadedBytes: item.size,
						speed: 0,
						error: null,
					});
					runtime.file = null;
					runtime.handle = null;
					await removeUploadHandle(id);
					toast.success(`上传完成：${result.node.name}`);
					invalidateFiles();
				} else {
					offset = await uploadCloudChunks({
						id,
						file,
						chunkSize: item.chunkSize,
						offset,
						signal: abort.signal,
						onProgress: (uploadedBytes) => {
							const currentSpeed = updateSpeed(id, uploadedBytes);
							patchItem(id, {
								uploadedBytes,
								speed: currentSpeed,
								status: "uploading",
							});
						},
					});
					if (abort.signal.aborted) {
						return;
					}
					const result = await api.uploads.completeCloud({
						id,
						parts: cloudPartsRef.current.get(id) ?? [],
					});
					cloudPartsRef.current.delete(id);
					patchItem(id, {
						status: "completed",
						uploadedBytes: item.size,
						speed: 0,
						error: null,
					});
					runtime.file = null;
					runtime.handle = null;
					await removeUploadHandle(id);
					toast.success(`上传完成：${result.node.name}`);
					invalidateFiles();
				}
			} catch (error) {
				if (abort.signal.aborted) {
					return;
				}
				patchItem(id, {
					status: "failed",
					error: errorMessage(error),
					speed: 0,
				});
				toast.error(`上传失败：${item.name}，${errorMessage(error)}`);
			} finally {
				await releaseLease(id);
				finish(id);
				pumpRef.current();
			}
		},
		[finish, getRuntime, invalidateFiles, patchItem, releaseLease, updateSpeed],
	);

	const pump = useCallback(() => {
		const max = Math.max(1, concurrency.current);
		for (const item of itemsRef.current) {
			if (activeIds.current.size >= max) {
				break;
			}
			if (activeIds.current.has(item.id)) {
				continue;
			}
			if (item.status === "queued" || item.status === "resuming") {
				void runTask(item.id);
			}
		}
	}, [runTask]);

	useEffect(() => {
		pumpRef.current = pump;
	}, [pump]);

	useEffect(() => {
		let cancelled = false;
		async function restore() {
			try {
				const [list, settings] = await Promise.all([
					api.uploads.list(),
					api.settings.get().catch(() => null),
				]);
				if (cancelled) {
					return;
				}
				if (settings?.quota.maxConcurrentUploads) {
					concurrency.current = Math.max(
						1,
						settings.quota.maxConcurrentUploads,
					);
				}
				const restored: UploadItem[] = [];
				for (const task of list.items) {
					const runtime = getRuntime(task.id);
					const handle = await loadUploadHandle(task.id);
					let file: File | null = null;
					if (handle) {
						runtime.handle = handle;
						if (await ensureReadPermission(handle)) {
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
				if (restored.length > 0) {
					setItems((previous) => {
						const known = new Set(previous.map((item) => item.id));
						return [
							...previous.filter(
								(item) =>
									item.status !== "completed" && item.status !== "cancelled",
							),
							...restored.filter((item) => !known.has(item.id)),
						];
					});
					setTimeout(() => pumpRef.current(), 300);
				}
			} catch {
				// 后端未就绪时静默失败，用户仍可新发起上传。
			}
		}
		void restore();
		return () => {
			cancelled = true;
		};
	}, [getRuntime]);

	useEffect(() => {
		const releaseOnUnload = () => {
			for (const runtime of runtimes.current.values()) {
				runtime.paused = true;
				runtime.abort?.abort();
			}
			for (const [id, runtime] of runtimes.current) {
				if (!runtime.leaseHeld) {
					continue;
				}
				runtime.leaseHeld = false;
				try {
					void fetch(`${serverBaseUrl}/rpc/uploads/lease`, {
						method: "POST",
						keepalive: true,
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							json: { id, action: "release", leaseId: runtime.leaseId },
						}),
					}).catch(() => undefined);
				} catch {
					// 租约会在服务端自动过期。
				}
			}
		};
		window.addEventListener("pagehide", releaseOnUnload);
		window.addEventListener("beforeunload", releaseOnUnload);
		return () => {
			window.removeEventListener("pagehide", releaseOnUnload);
			window.removeEventListener("beforeunload", releaseOnUnload);
			releaseOnUnload();
		};
	}, []);

	const ensureFolder = useCallback(
		async (
			path: string,
			rootParentId: string | null,
			cache: Map<string, string | null>,
		) => {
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
					const created = await api.files.createFolder({
						parentId,
						name: part,
					});
					cache.set(current, created.node.id);
					parentId = created.node.id;
				} catch {
					const listing = await api.files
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
		},
		[],
	);

	const enqueueSelection = useCallback(
		async (
			selection: DirectorySelection,
			options?: { parentId?: string | null; conflict?: ConflictPolicy },
		) => {
			if (selection.files.length === 0 && selection.folders.length === 0) {
				return;
			}
			const rootParentId =
				options?.parentId !== undefined
					? options.parentId
					: dialogTarget.current.parentId;
			const policy = options?.conflict ?? conflictRef.current;
			setEnqueuing(true);
			const cache = new Map<string, string | null>([["", rootParentId]]);
			try {
				const folders = [...new Set(selection.folders.map(normalizeFolderKey))]
					.filter(Boolean)
					.sort((a, b) => a.split("/").length - b.split("/").length);
				for (const folder of folders) {
					await ensureFolder(folder, rootParentId, cache);
				}

				const newItems: UploadItem[] = [];
				let skipped = 0;
				let conflicts = 0;
				let quotaError = false;

				for (const entry of selection.files) {
					const normalized = normalizeFolderKey(entry.path);
					const segments = normalized.split("/");
					const name = segments.pop() ?? entry.file.name;
					const dir = segments.join("/");
					await ensureFolder(dir, rootParentId, cache);

					try {
						const result = await api.uploads.create({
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
						const runtime = getRuntime(result.task.id);
						runtime.file = entry.file;
						runtime.handle = entry.handle ?? null;
						runtime.lastAt = 0;
						runtime.lastBytes = result.task.uploadedBytes;
						runtime.speed = 0;
						if (entry.handle) {
							await saveUploadHandle(result.task.id, entry.handle);
						}
						newItems.push(toItem(result.task, "queued"));
					} catch (error) {
						const message = errorMessage(error);
						if (message.includes("存储空间不足") || message.includes("配额")) {
							quotaError = true;
							toast.error(message);
							break;
						}
						toast.error(`无法创建上传任务：${name}，${message}`);
					}
				}

				if (newItems.length > 0) {
					setItems((previous) => [...previous, ...newItems]);
					toast.success(`已加入 ${newItems.length} 个上传任务`);
					setTimeout(() => pumpRef.current(), 50);
				}
				if (skipped > 0) {
					toast.info(`已跳过 ${skipped} 个同名文件`);
				}
				if (conflicts > 0) {
					toast.warning(`${conflicts} 个同名文件未创建任务，请调整冲突策略`);
				}
				if (quotaError) {
					queryClient.invalidateQueries({ queryKey: ["storage", "usage"] });
				}
			} finally {
				setEnqueuing(false);
			}
		},
		[ensureFolder, getRuntime, queryClient],
	);

	const pause = useCallback(
		async (id: string) => {
			const runtime = getRuntime(id);
			runtime.paused = true;
			runtime.abort?.abort();
			if (runtime.heartbeat) {
				clearInterval(runtime.heartbeat);
				runtime.heartbeat = null;
			}
			activeIds.current.delete(id);
			try {
				await releaseLease(id);
				await api.uploads.pause({ id });
				patchItem(id, { status: "paused", speed: 0 });
			} catch (error) {
				toast.error(errorMessage(error));
			}
		},
		[getRuntime, patchItem, releaseLease],
	);

	const resume = useCallback(
		async (id: string) => {
			const runtime = getRuntime(id);
			if (!runtime.file && runtime.handle) {
				const granted = await ensureReadPermission(runtime.handle);
				if (granted) {
					try {
						runtime.file = await runtime.handle.getFile();
					} catch {
						runtime.file = null;
					}
				}
			}
			if (!runtime.file) {
				patchItem(id, {
					status: "needs-file",
					error: "请重新选择原文件后继续",
				});
				return;
			}
			runtime.lastAt = 0;
			try {
				await api.uploads.resume({ id });
				patchItem(id, { status: "queued", error: null });
				setTimeout(() => pumpRef.current(), 30);
			} catch (error) {
				toast.error(errorMessage(error));
			}
		},
		[getRuntime, patchItem],
	);

	const cancel = useCallback(
		async (id: string) => {
			const runtime = getRuntime(id);
			runtime.paused = true;
			runtime.abort?.abort();
			activeIds.current.delete(id);
			await releaseLease(id);
			try {
				await api.uploads.cancel({ id });
			} catch {
				// 任务可能已结束。
			}
			await removeUploadHandle(id);
			cloudPartsRef.current.delete(id);
			runtimes.current.delete(id);
			setItems((previous) => previous.filter((item) => item.id !== id));
			toast.info("已停止上传并清理未完成分片");
		},
		[getRuntime, releaseLease],
	);

	const pauseAll = useCallback(async () => {
		const targets = itemsRef.current.filter((item) =>
			["queued", "uploading", "resuming", "processing"].includes(item.status),
		);
		await Promise.all(targets.map((item) => pause(item.id)));
	}, [pause]);

	const resumeAll = useCallback(async () => {
		const targets = itemsRef.current.filter(
			(item) => item.status === "paused" || item.status === "failed",
		);
		await Promise.all(targets.map((item) => resume(item.id)));
	}, [resume]);

	const cancelAll = useCallback(async () => {
		const targets = itemsRef.current.filter(
			(item) => item.status !== "completed",
		);
		await Promise.all(targets.map((item) => cancel(item.id)));
	}, [cancel]);

	const clearFinished = useCallback(() => {
		setItems((previous) =>
			previous.filter(
				(item) => item.status !== "completed" && item.status !== "cancelled",
			),
		);
	}, []);

	const replaceFile = useCallback(
		async (id: string, file: File) => {
			const runtime = getRuntime(id);
			runtime.file = file;
			runtime.lastAt = 0;
			runtime.speed = 0;
			patchItem(id, { status: "queued", error: null, speed: 0 });
			try {
				await api.uploads.resume({ id });
			} catch {
				// 部分后端在恢复时不需要显式 resume。
			}
			setTimeout(() => pumpRef.current(), 30);
		},
		[getRuntime, patchItem],
	);

	const overall = useMemo(() => {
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
	}, [items]);

	const value = useMemo<UploadContextValue>(
		() => ({
			items,
			overall,
			dialogOpen,
			openDialog: (parentId, name) => {
				dialogTarget.current =
					parentId !== undefined
						? { parentId, name: name ?? "根目录" }
						: defaultTargetRef.current;
				setDialogTargetState(dialogTarget.current);
				setDialogOpen(true);
			},
			closeDialog: () => setDialogOpen(false),
			enqueuing,
			conflict,
			setConflict,
			dialogTarget: dialogTargetState,
			defaultTarget,
			setDefaultTarget: (parentId, name) => {
				setDefaultTargetState((previous) =>
					previous.parentId === parentId && previous.name === name
						? previous
						: { parentId, name },
				);
			},
			enqueueSelection,
			pause,
			resume,
			cancel,
			pauseAll,
			resumeAll,
			cancelAll,
			clearFinished,
			replaceFile,
		}),
		[
			cancel,
			cancelAll,
			clearFinished,
			conflict,
			defaultTarget,
			dialogOpen,
			dialogTargetState,
			enqueueSelection,
			enqueuing,
			items,
			overall,
			pause,
			pauseAll,
			replaceFile,
			resume,
			resumeAll,
		],
	);

	return <UploadContext value={value}>{children}</UploadContext>;
}

export function useUploads() {
	const value = use(UploadContext);
	if (!value) {
		throw new Error("useUploads 必须在 UploadProvider 内使用");
	}
	return value;
}

async function uploadLocalChunks({
	id,
	file,
	chunkSize,
	offset,
	signal,
	onProgress,
}: {
	id: string;
	file: File;
	chunkSize: number;
	offset: number;
	signal: AbortSignal;
	onProgress: (uploadedBytes: number) => void;
}) {
	let current = offset;
	let attempt = 0;
	while (current < file.size) {
		if (signal.aborted) {
			throw new DOMException("aborted", "AbortError");
		}
		const end = Math.min(current + chunkSize, file.size);
		const chunk = file.slice(current, end);
		try {
			const response = await fetch(
				dataUrl(`/data/uploads/${id}/chunks?offset=${current}`),
				{
					method: "POST",
					body: chunk,
					credentials: "include",
					headers: {
						"Content-Type": "application/octet-stream",
					},
					signal,
				},
			);
			if (!response.ok) {
				throw new Error(
					(await response.text()) || `分片上传失败（${response.status}）`,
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
			attempt += 1;
			if (attempt >= 3) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
		}
	}
	return current;
}

async function uploadCloudChunks({
	id,
	file,
	chunkSize,
	offset,
	signal,
	onProgress,
}: {
	id: string;
	file: File;
	chunkSize: number;
	offset: number;
	signal: AbortSignal;
	onProgress: (uploadedBytes: number) => void;
}) {
	let current = offset;
	const parts: { partNumber: number; etag: string }[] =
		cloudPartsRef.current.get(id) ?? [];
	while (current < file.size) {
		if (signal.aborted) {
			throw new DOMException("aborted", "AbortError");
		}
		const partNumber = Math.floor(current / chunkSize) + 1;
		const end = Math.min(current + chunkSize, file.size);
		const presigned = await api.uploads.presign({
			id,
			partNumbers: [partNumber],
		});
		const target = presigned.parts.find(
			(part) => part.partNumber === partNumber,
		);
		if (!target) {
			throw new Error("未能获取分片签名地址");
		}
		const chunk = file.slice(current, end);
		const response = await fetch(target.url, {
			method: "PUT",
			body: chunk,
			signal,
		});
		if (!response.ok) {
			throw new Error(`云存储分片上传失败（${response.status}）`);
		}
		const etag = (response.headers.get("ETag") ?? `"${partNumber}"`).replaceAll(
			'"',
			"",
		);
		const existingIndex = parts.findIndex(
			(part) => part.partNumber === partNumber,
		);
		if (existingIndex >= 0) {
			parts[existingIndex] = { partNumber, etag };
		} else {
			parts.push({ partNumber, etag });
		}
		cloudPartsRef.current.set(id, parts);
		current = end;
		onProgress(current);
	}
	cloudPartsRef.current.set(id, parts);
	return current;
}
