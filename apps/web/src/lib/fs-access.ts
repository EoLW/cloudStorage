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

export function supportsFileSystemAccess() {
	if (typeof window === "undefined") {
		return false;
	}
	const picker = window as FilePickerWindow;
	return typeof picker.showOpenFilePicker === "function";
}

export function supportsDirectoryPicker() {
	if (typeof window === "undefined") {
		return false;
	}
	const picker = window as FilePickerWindow;
	return typeof picker.showDirectoryPicker === "function";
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
	if (typeof picker.showOpenFilePicker !== "function") {
		return null;
	}
	const handles = await picker.showOpenFilePicker({ multiple: true });
	const results: { file: File; handle: FsFileHandle }[] = [];
	for (const handle of handles) {
		const file = await handle.getFile();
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
	if (typeof picker.showDirectoryPicker !== "function") {
		return null;
	}
	const root = await picker.showDirectoryPicker({ mode: "read" });
	return collectDirectory(root, "");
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
			const file = await handle.getFile();
			files.push({ file, path: entryPath, handle });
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

export async function collectDroppedItems(
	items: DataTransferItemList,
): Promise<DirectorySelection> {
	const files: DirectorySelection["files"] = [];
	const folders: string[] = [];

	const walkHandle = async (handle: FileSystemHandle, path: string) => {
		if (handle.kind === "file") {
			const fileHandle = handle as FsFileHandle;
			const file = await fileHandle.getFile();
			files.push({ file, path, handle: fileHandle });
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
		const factory = getHandle(item);
		if (factory) {
			const handle = await factory.call(item);
			if (handle) {
				await walkHandle(
					handle,
					handle.kind === "directory" ? handle.name : "",
				);
				continue;
			}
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
