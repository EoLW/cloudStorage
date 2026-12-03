import { del, get, set } from "idb-keyval";

import type { FsFileHandle } from "./fs-access";

const PREFIX = "cloudstorage:upload-handle:";

export async function saveUploadHandle(taskId: string, handle: FsFileHandle) {
	try {
		await set(`${PREFIX}${taskId}`, handle);
	} catch {
		// IndexedDB 在隐私模式下可能不可用，此时仅影响刷新恢复。
	}
}

export async function loadUploadHandle(
	taskId: string,
): Promise<FsFileHandle | null> {
	try {
		const handle = await get<FsFileHandle>(`${PREFIX}${taskId}`);
		return handle ?? null;
	} catch {
		return null;
	}
}

export async function removeUploadHandle(taskId: string) {
	try {
		await del(`${PREFIX}${taskId}`);
	} catch {
		// 忽略清理失败。
	}
}
