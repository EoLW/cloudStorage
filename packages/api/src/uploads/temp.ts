import { mkdir, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";

/** 临时分片文件名后缀；孤儿扫描按它从文件名反推任务标识。 */
export const TEMP_UPLOAD_SUFFIX = ".part";

export function uploadsDir(rootDir: string): string {
	return resolve(rootDir, ".uploads");
}

export function tempUploadPath(rootDir: string, taskId: string): string {
	const dir = uploadsDir(rootDir);
	const target = resolve(dir, `${taskId}${TEMP_UPLOAD_SUFFIX}`);
	if (!target.startsWith(dir)) throw new Error("上传临时路径越界");
	return target;
}

export async function ensureUploadsDir(rootDir: string): Promise<void> {
	await mkdir(uploadsDir(rootDir), { recursive: true });
}

export async function removeTempUpload(
	rootDir: string,
	taskId: string,
): Promise<void> {
	await rm(tempUploadPath(rootDir, taskId), { force: true }).catch(
		() => undefined,
	);
}

export async function fileSize(path: string): Promise<number> {
	try {
		const info = await stat(path);
		return info.size;
	} catch {
		return 0;
	}
}
