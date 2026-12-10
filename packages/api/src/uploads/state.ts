import { UploadError } from "./errors";

/** 终态不可再迁移：已完成、已取消。 */
export const TERMINAL_UPLOAD_STATUSES = ["completed", "cancelled"] as const;

export function isTerminalUploadStatus(status: string): boolean {
	return (TERMINAL_UPLOAD_STATUSES as readonly string[]).includes(status);
}

/**
 * 所有会推进生命周期的动作在写入前都要过这一关。
 * 已结束的任务不能被重新置为上传中、暂停或恢复。
 */
export function assertNotTerminal(status: string): void {
	if (!isTerminalUploadStatus(status)) return;
	throw new UploadError(
		"status_not_allowed",
		status === "completed" ? "上传任务已经完成" : "上传任务已取消",
	);
}
