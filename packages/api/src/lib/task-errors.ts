/** 任务级错误文案统一截断为 500 字，与既有任务错误列一致。 */
export function truncateTaskError(error: unknown): string {
	const message =
		error instanceof Error ? error.message : String(error ?? "未知错误");
	return message.slice(0, 500);
}
