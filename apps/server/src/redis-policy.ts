export type RedisPolicyCheck = {
	status: "ok" | "warn";
	detail: string;
	fix?: string;
};

/** PING 已通过。托管实例可能禁用 INFO，策略不可读不影响连通性。 */
export async function checkRedisPolicy(
	readMemoryInfo: () => Promise<string>,
): Promise<RedisPolicyCheck> {
	let info: string;
	try {
		info = await readMemoryInfo();
	} catch (error) {
		const restricted =
			error instanceof Error &&
			/NOPERM|permission|denied|disabled|unknown command/i.test(error.message);
		return {
			status: "warn",
			detail: `策略未知（${restricted ? "权限受限" : "无法读取 INFO memory"}，请人工确认设为 noeviction）`,
		};
	}
	const policy = /^maxmemory_policy:[ \t]*([a-z0-9-]+)[ \t]*$/im
		.exec(info)?.[1]
		?.toLowerCase();
	if (!policy) {
		return {
			status: "warn",
			detail:
				"策略未知（INFO memory 未提供 maxmemory_policy，请人工确认设为 noeviction）",
		};
	}
	if (policy === "noeviction") {
		return { status: "ok", detail: "maxmemory-policy noeviction" };
	}
	return {
		status: "warn",
		detail: `maxmemory-policy 为 ${policy}，内存不足时 BullMQ 队列、执行锁与 WebDAV 锁可能被淘汰`,
		fix: "在目标实例执行 CONFIG SET maxmemory-policy noeviction，并在 redis.conf 写入 maxmemory-policy noeviction 或在 Docker Compose 的 redis-server 启动参数中加入 --maxmemory-policy noeviction",
	};
}

export function formatRedisPolicy(check: RedisPolicyCheck): string {
	if (check.status === "ok") return check.detail;
	return `警告：${check.detail}${check.fix ? `。修复：${check.fix}` : ""}`;
}
