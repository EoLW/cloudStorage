export const AI_CONFIG_MUTATION_INVALIDATE_KEYS = [
	["ai", "config"],
	["ai", "index-status"],
	["ai", "availability"],
] as const;

export interface AiConfigInvalidateClientLike {
	invalidateQueries: (filters: {
		queryKey: readonly unknown[];
	}) => Promise<void>;
}

/**
 * 保存 AI 模型配置后，同步失效配置、索引状态与抽屉可用性三类查询缓存，
 * 防止 30 秒 staleTime 内前端抽屉状态陈旧。
 */
export async function invalidateAiConfigCaches(
	queryClient: AiConfigInvalidateClientLike,
): Promise<void> {
	await Promise.all(
		AI_CONFIG_MUTATION_INVALIDATE_KEYS.map((queryKey) =>
			queryClient.invalidateQueries({ queryKey }),
		),
	);
}
