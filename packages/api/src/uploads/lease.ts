/** 租约有效期：2 分钟。 */
export const UPLOAD_LEASE_TTL_MS = 2 * 60 * 1000;

/** 客户端心跳间隔：30 秒。服务端只负责续期，不主动调度心跳。 */
export const UPLOAD_LEASE_HEARTBEAT_MS = 30 * 1000;
