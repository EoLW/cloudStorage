import { UploadError } from "./errors";

/** 租约有效期：2 分钟。 */
export const UPLOAD_LEASE_TTL_MS = 2 * 60 * 1000;

/** 客户端心跳间隔：30 秒。服务端只负责续期，不主动调度心跳。 */
export const UPLOAD_LEASE_HEARTBEAT_MS = 30 * 1000;

/** 任务行上与租约有关的两列；租约是「某一时刻只有一个写入者」的授权。 */
export type UploadLeaseState = {
	leaseId: string | null;
	leaseExpiresAt: Date | null;
};

/**
 * 租约仍然有效的唯一判据：标识相符且未过期。
 * 写入、完成与取消都过这一关；释放租约不校验，避免客户端卸载时卡死。
 */
export function hasValidUploadLease(
	lease: UploadLeaseState,
	leaseId: string | null | undefined,
	at: Date,
): boolean {
	if (!leaseId || lease.leaseId !== leaseId) return false;
	if (!lease.leaseExpiresAt) return false;
	return lease.leaseExpiresAt.getTime() > at.getTime();
}

/** 租约失效只有一种文案，条件更新落空后也用它构造同一个错误。 */
export function leaseLostError(): UploadError {
	return new UploadError("lease_lost", "上传租约已失效，请重新获取后重试");
}

export function assertUploadLease(
	lease: UploadLeaseState,
	leaseId: string | null | undefined,
	at: Date,
): void {
	if (hasValidUploadLease(lease, leaseId, at)) return;
	throw leaseLostError();
}
