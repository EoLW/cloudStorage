import { UploadError } from "./errors";

/** 上传任务的持久化状态；状态集合与数据库中的文本值保持一致。 */
export const UPLOAD_STATUSES = [
	"queued",
	"uploading",
	"paused",
	"resuming",
	"processing",
	"completed",
	"failed",
	"cancelled",
] as const;

export type UploadStatus = (typeof UPLOAD_STATUSES)[number];

/** 终态不可再迁移：已完成、已取消。 */
export const TERMINAL_UPLOAD_STATUSES = ["completed", "cancelled"] as const;

export function isTerminalUploadStatus(status: string): boolean {
	return status === "completed" || status === "cancelled";
}

/**
 * 所有会推进生命周期的动作在写入前都要过这一关。
 * 已结束的任务不能被重新置为上传中、暂停或恢复。
 */
export function assertNotTerminal(status: string): void {
	if (status === "completed") {
		throw new UploadError("status_not_allowed", "上传任务已经完成");
	}
	if (status === "cancelled") {
		throw new UploadError("status_not_allowed", "上传任务已取消");
	}
}
