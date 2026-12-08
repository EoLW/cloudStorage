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
	useSyncExternalStore,
} from "react";
import { toast } from "sonner";

import { api, getApiBaseUrl } from "@/lib/api";
import type { DirectorySelection } from "@/lib/fs-access";
import {
	type ConflictPolicy,
	createBrowserHandleStore,
	createSessionLeaseStore,
	EMPTY_UPLOAD_SNAPSHOT,
	UploadController,
	type UploadControllerEvent,
	type UploadItem,
	type UploadItemStatus,
	type UploadOverall,
} from "@/lib/upload-controller";

export type { UploadItem, UploadItemStatus };

type UploadContextValue = {
	items: UploadItem[];
	overall: UploadOverall;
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

const getServerSnapshot = () => EMPTY_UPLOAD_SNAPSHOT;

export function UploadProvider({ children }: { children: React.ReactNode }) {
	const queryClient = useQueryClient();
	const [dialogOpen, setDialogOpen] = useState(false);
	const [conflict, setConflict] = useState<ConflictPolicy>("keepBoth");
	const [dialogTargetState, setDialogTargetState] = useState<{
		parentId: string | null;
		name: string;
	}>({ parentId: null, name: "根目录" });
	const [defaultTarget, setDefaultTargetState] = useState<{
		parentId: string | null;
		name: string;
	}>({ parentId: null, name: "根目录" });

	const defaultTargetRef = useRef(defaultTarget);
	const conflictRef = useRef(conflict);
	const dialogTargetRef = useRef(dialogTargetState);

	useEffect(() => {
		defaultTargetRef.current = defaultTarget;
	}, [defaultTarget]);

	useEffect(() => {
		conflictRef.current = conflict;
	}, [conflict]);

	const invalidateFiles = useCallback(() => {
		void queryClient.invalidateQueries({ queryKey: ["files"] });
		void queryClient.invalidateQueries({ queryKey: ["storage", "usage"] });
		void queryClient.invalidateQueries({ queryKey: ["recent"] });
		void queryClient.invalidateQueries({ queryKey: ["favorites"] });
	}, [queryClient]);

	const handleEvent = useCallback(
		(event: UploadControllerEvent) => {
			switch (event.type) {
				case "completed":
					toast.success(`上传完成：${event.name}`);
					invalidateFiles();
					break;
				case "failed":
					toast.error(`上传失败：${event.name}，${event.message}`);
					break;
				case "enqueued":
					toast.success(`已加入 ${event.count} 个上传任务`);
					break;
				case "skipped":
					toast.info(`已跳过 ${event.count} 个同名文件`);
					break;
				case "conflicts":
					toast.warning(`${event.count} 个同名文件未创建任务，请调整冲突策略`);
					break;
				case "quota-exceeded":
					toast.error(event.message);
					void queryClient.invalidateQueries({
						queryKey: ["storage", "usage"],
					});
					break;
				case "create-failed":
					toast.error(`无法创建上传任务：${event.name}，${event.message}`);
					break;
				case "cancelled":
					toast.info("已停止上传并清理未完成分片");
					break;
				case "error":
					toast.error(event.message);
					break;
			}
		},
		[invalidateFiles, queryClient],
	);

	const handleEventRef = useRef(handleEvent);
	useEffect(() => {
		handleEventRef.current = handleEvent;
	}, [handleEvent]);

	const [controller] = useState(
		() =>
			new UploadController({
				api,
				serverBaseUrl: getApiBaseUrl,
				handleStore: createBrowserHandleStore(),
				leaseStore: createSessionLeaseStore(),
				onEvent: (event) => handleEventRef.current(event),
			}),
	);

	const snapshot = useSyncExternalStore(
		controller.subscribe,
		controller.getSnapshot,
		getServerSnapshot,
	);

	useEffect(() => {
		let cancelled = false;
		void controller.restore({ isCancelled: () => cancelled });
		return () => {
			cancelled = true;
		};
	}, [controller]);

	useEffect(() => {
		const releaseOnUnload = () => controller.releaseBeacon();
		window.addEventListener("pagehide", releaseOnUnload);
		window.addEventListener("beforeunload", releaseOnUnload);
		return () => {
			window.removeEventListener("pagehide", releaseOnUnload);
			window.removeEventListener("beforeunload", releaseOnUnload);
			releaseOnUnload();
		};
	}, [controller]);

	const openDialog = useCallback((parentId?: string | null, name?: string) => {
		dialogTargetRef.current =
			parentId !== undefined
				? { parentId, name: name ?? "根目录" }
				: defaultTargetRef.current;
		setDialogTargetState(dialogTargetRef.current);
		setDialogOpen(true);
	}, []);

	const closeDialog = useCallback(() => setDialogOpen(false), []);

	const setDefaultTarget = useCallback(
		(parentId: string | null, name: string) => {
			setDefaultTargetState((previous) =>
				previous.parentId === parentId && previous.name === name
					? previous
					: { parentId, name },
			);
		},
		[],
	);

	const enqueueSelection = useCallback(
		(
			selection: DirectorySelection,
			options?: { parentId?: string | null; conflict?: ConflictPolicy },
		) =>
			controller.enqueueSelection(selection, {
				parentId:
					options?.parentId !== undefined
						? options.parentId
						: dialogTargetRef.current.parentId,
				conflict: options?.conflict ?? conflictRef.current,
			}),
		[controller],
	);

	const value = useMemo<UploadContextValue>(
		() => ({
			items: snapshot.items,
			overall: snapshot.overall,
			dialogOpen,
			openDialog,
			closeDialog,
			enqueuing: snapshot.enqueuing,
			conflict,
			setConflict,
			dialogTarget: dialogTargetState,
			defaultTarget,
			setDefaultTarget,
			enqueueSelection,
			pause: (id) => controller.pause(id),
			resume: (id) => controller.resume(id),
			cancel: (id) => controller.cancel(id),
			pauseAll: () => controller.pauseAll(),
			resumeAll: () => controller.resumeAll(),
			cancelAll: () => controller.cancelAll(),
			clearFinished: () => controller.clearFinished(),
			replaceFile: (id, file) => controller.replaceFile(id, file),
		}),
		[
			closeDialog,
			conflict,
			controller,
			defaultTarget,
			dialogOpen,
			dialogTargetState,
			enqueueSelection,
			openDialog,
			setDefaultTarget,
			snapshot.enqueuing,
			snapshot.items,
			snapshot.overall,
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
