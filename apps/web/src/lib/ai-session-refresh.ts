export const INITIAL_AI_CHAT_STAGE_MESSAGE = "正在准备问答";

export interface AiSessionQueryClientLike {
	cancelQueries: (filters: { queryKey: readonly unknown[] }) => Promise<void>;
	invalidateQueries: (filters: {
		queryKey: readonly unknown[];
	}) => Promise<void>;
	fetchQuery: <T>(options: {
		queryKey: readonly unknown[];
		queryFn: () => Promise<T>;
		staleTime: number;
	}) => Promise<T>;
}

/**
 * SSE 结束（done/aborted）后的会话刷新协调：
 * 先取消早发 `session` 事件触发的在途旧查询，再强制以 `staleTime: 0` 拉取最新落库消息，
 * 避免短流结束后旧的空查询晚到覆盖新消息导致面板空白。
 */
export async function refreshAiSessionAfterStream<TSession>(
	queryClient: AiSessionQueryClientLike,
	userId: string,
	sessionId: string,
	fetchSession: (sessionId: string) => Promise<TSession>,
): Promise<TSession> {
	const sessionKey = ["ai", "session", userId, sessionId] as const;
	await queryClient.cancelQueries({ queryKey: sessionKey });
	const [, refreshed] = await Promise.all([
		queryClient.invalidateQueries({ queryKey: ["ai", "sessions", userId] }),
		queryClient.fetchQuery({
			queryKey: sessionKey,
			queryFn: () => fetchSession(sessionId),
			staleTime: 0,
		}),
	]);
	return refreshed;
}
