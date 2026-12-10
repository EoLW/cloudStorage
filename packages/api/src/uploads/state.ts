import { UploadError } from "./errors";

/** 终态不可再迁移：已完成、已取消。 */
export const TERMINAL_UPLOAD_STATUSES = ["completed", "cancelled"] as const;

/** 只有上传中的任务能追加分片；其余状态一律在落盘之前拒绝。 */
export const WRITABLE_UPLOAD_STATUSES = ["uploading"] as const;

export function isTerminalUploadStatus(status: string): boolean {
	return (TERMINAL_UPLOAD_STATUSES as readonly string[]).includes(status);
}

const NOT_WRITABLE_MESSAGES: Record<string, string> = {
	queued: "上传任务尚未开始，请先取得租约",
	paused: "上传任务已暂停，请先恢复上传",
	resuming: "上传任务正在恢复，请稍后重试",
	failed: "上传任务已失败，请重新开始上传",
	completed: "上传任务已经完成",
	cancelled: "上传任务已取消",
};

/** 不可写入时的错误对象；并发条件更新失败后也要用同一份文案。 */
export function notWritableError(status: string): UploadError {
	return new UploadError(
		"status_not_allowed",
		NOT_WRITABLE_MESSAGES[status] ?? "上传任务当前不可写入分片",
	);
}

/** 暂停、失败、排队中的任务写分片是状态类错误，且不会把状态改回上传中。 */
export function assertWritableStatus(status: string): void {
	if ((WRITABLE_UPLOAD_STATUSES as readonly string[]).includes(status)) return;
	throw notWritableError(status);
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
