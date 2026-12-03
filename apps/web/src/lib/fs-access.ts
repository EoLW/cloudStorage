export type FsFileHandle = FileSystemFileHandle & {
	queryPermission?: (descriptor?: {
		mode: "read" | "readwrite";
	}) => Promise<PermissionState>;
	requestPermission?: (descriptor?: {
		mode: "read" | "readwrite";
	}) => Promise<PermissionState>;
};

export type FsDirectoryHandle = FileSystemDirectoryHandle & {
	values?: () => AsyncIterableIterator<
		FileSystemFileHandle | FileSystemDirectoryHandle
	>;
};

type FilePickerWindow = Window & {
	showOpenFilePicker?: (options?: {
		multiple?: boolean;
		excludeAcceptAllOption?: boolean;
		types?: { description?: string; accept: Record<string, string[]> }[];
	}) => Promise<FsFileHandle[]>;
	showDirectoryPicker?: (options?: {
		mode?: "read" | "readwrite";
	}) => Promise<FsDirectoryHandle>;
};

/**
 * Electron 外壳（Cursor、VS Code 等内置浏览器）把 File System Access 权限交给主进程的
 * setPermissionRequestHandler 代理；未授予时选择器仍返回句柄，但 getFile() 会抛
 * NotAllowedError。这里按「不支持句柄」处理，让调用方回退到 <input type="file">。
 */
function isElectronShell() {
	return (
		typeof navigator !== "undefined" && /\bElectron\//.test(navigator.userAgent)
	);
}

let handlesBlocked = false;

function blockHandles() {
	handlesBlocked = true;
}

export function isFileSystemAccessBlocked() {
	return handlesBlocked;
}

function pickerAvailable() {
	if (typeof window === "undefined" || handlesBlocked || isElectronShell()) {
		return false;
	}
	return true;
}

export function supportsFileSystemAccess() {
	if (!pickerAvailable()) {
		return false;
	}
	return typeof (window as FilePickerWindow).showOpenFilePicker === "function";
}

export function supportsDirectoryPicker() {
	if (!pickerAvailable()) {
		return false;
	}
	return typeof (window as FilePickerWindow).showDirectoryPicker === "function";
}

async function readHandleFile(handle: FsFileHandle): Promise<File | null> {
	try {
		return await handle.getFile();
	} catch (error) {
		if ((error as DOMException)?.name === "NotAllowedError") {
			blockHandles();
		}
		return null;
	}
}

export async function ensureReadPermission(
	handle: FsFileHandle,
): Promise<boolean> {
	try {
		if (handle.queryPermission) {
			const state = await handle.queryPermission({ mode: "read" });
			if (state === "granted") {
				return true;
			}
			if (state === "denied") {
				return false;
			}
		}
		if (handle.requestPermission) {
			return (await handle.requestPermission({ mode: "read" })) === "granted";
		}
		return true;
	} catch {
		return false;
	}
}

export async function pickFilesWithHandles(): Promise<
	{ file: File; handle: FsFileHandle }[] | null
> {
	const picker = window as FilePickerWindow;
	if (!supportsFileSystemAccess() || !picker.showOpenFilePicker) {
		return null;
	}
	const handles = await picker.showOpenFilePicker({ multiple: true });
	const results: { file: File; handle: FsFileHandle }[] = [];
	for (const handle of handles) {
		if (!(await ensureReadPermission(handle))) {
			blockHandles();
			return null;
		}
		const file = await readHandleFile(handle);
		if (!file) {
			// 任一文件读不到就整体回退，避免只上传用户选中内容的一部分。
			return null;
		}
		results.push({ file, handle });
	}
	return results;
}

export type DirectorySelection = {
	files: { file: File; path: string; handle?: FsFileHandle }[];
	folders: string[];
};

export async function pickDirectoryWithHandles(): Promise<DirectorySelection | null> {
	const picker = window as FilePickerWindow;
	if (!supportsDirectoryPicker() || !picker.showDirectoryPicker) {
		return null;
	}
	const root = await picker.showDirectoryPicker({ mode: "read" });
	const selection = await collectDirectory(root, "");
	if (handlesBlocked) {
		// 目录句柄读不到内容时让调用方回退到 <input webkitdirectory>。
		return null;
	}
	return selection;
}

export async function collectDirectory(
	directory: FsDirectoryHandle,
	basePath: string,
): Promise<DirectorySelection> {
	const files: DirectorySelection["files"] = [];
	const folders: string[] = [];
	const prefix = basePath ? `${basePath}/` : "";
	if (basePath) {
		folders.push(basePath);
	}
	const iterator = directory.values?.();
	if (!iterator) {
		return { files, folders };
	}
	for await (const entry of iterator) {
		const entryPath = `${prefix}${entry.name}`;
		if (entry.kind === "file") {
			const handle = entry as FsFileHandle;
			const file = await readHandleFile(handle);
			if (file) {
				files.push({ file, path: entryPath, handle });
			}
		} else {
			const nested = await collectDirectory(
				entry as FsDirectoryHandle,
				entryPath,
			);
			files.push(...nested.files);
			folders.push(...nested.folders);
		}
	}
	return { files, folders };
}

function isDirectoryItem(item: DataTransferItem) {
	return (
		(
			item as DataTransferItem & {
				webkitGetAsEntry?: () => { isDirectory: boolean } | null;
			}
		).webkitGetAsEntry?.()?.isDirectory === true
	);
}

export function containsDirectoryItems(items: DataTransferItemList) {
	return Array.from(items).some(
		(item) => item.kind === "file" && isDirectoryItem(item),
	);
}

export async function collectDroppedItems(
	items: DataTransferItemList,
): Promise<DirectorySelection> {
	const files: DirectorySelection["files"] = [];
	const folders: string[] = [];
	const useHandles = supportsFileSystemAccess();

	const walkHandle = async (handle: FileSystemHandle, path: string) => {
		if (handle.kind === "file") {
			const fileHandle = handle as FsFileHandle;
			const file = await readHandleFile(fileHandle);
			if (file) {
				files.push({ file, path, handle: fileHandle });
			}
			return;
		}
		const directory = handle as FsDirectoryHandle;
		if (path) {
			folders.push(path);
		}
		const iterator = directory.values?.();
		if (!iterator) {
			return;
		}
		for await (const entry of iterator) {
			await walkHandle(entry, `${path ? `${path}/` : ""}${entry.name}`);
		}
	};

	const getHandle = (item: DataTransferItem) =>
		(
			item as DataTransferItem & {
				getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>;
			}
		).getAsFileSystemHandle;

	const entries = Array.from(items);
	for (const item of entries) {
		if (item.kind !== "file") {
			continue;
		}
		const factory = useHandles ? getHandle(item) : undefined;
		if (factory) {
			try {
				const handle = await factory.call(item);
				if (handle) {
					await walkHandle(
						handle,
						handle.kind === "directory" ? handle.name : "",
					);
					continue;
				}
			} catch {
				// 句柄被拒绝时退回普通文件读取。
			}
		}
		if (isDirectoryItem(item)) {
			// 没有可读句柄就无法递归目录，跳过以免生成 0 字节文件。
			continue;
		}
		const file = item.getAsFile();
		if (file) {
			files.push({ file, path: file.name });
		}
	}

	return { files, folders };
}

export function selectionFromFileList(
	fileList: FileList | File[],
): DirectorySelection {
	const files = Array.from(fileList).map((file) => {
		const relative = (file as File & { webkitRelativePath?: string })
			.webkitRelativePath;
		return {
			file,
			path: relative && relative.length > 0 ? relative : file.name,
		};
	});
	const folders = new Set<string>();
	for (const entry of files) {
		const parts = entry.path.split("/");
		for (let index = 1; index < parts.length; index += 1) {
			folders.add(parts.slice(0, index).join("/"));
		}
	}
	return { files, folders: Array.from(folders) };
}
