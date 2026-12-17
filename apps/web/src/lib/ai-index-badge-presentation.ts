import type { AiNodeIndexStatus } from "./api-types";

export const ALLOWED_UI_ICON_SIZE_CLASSES = [
	"size-3.5",
	"size-4",
	"size-6",
] as const;

export const AI_INDEX_BADGE_ICON_SIZE = "size-3.5" as const;

export type AiIndexBadgeColor =
	| "default"
	| "success"
	| "accent"
	| "warning"
	| "danger";

export type AiIndexBadgeIconKind =
	| "sparkles"
	| "check"
	| "alert"
	| "clock"
	| "loader"
	| "ban";

export interface AiIndexBadgePresentation {
	label: string;
	color: AiIndexBadgeColor;
	tooltipText: string;
	iconKind: AiIndexBadgeIconKind;
	iconClassName: string;
	actionIconClassName: string;
	canTrigger: boolean;
	actionLabel: string;
}

/**
 * 根据文档索引状态与开关状态解析徽章文案、语义色与图标类名。
 * 所有图标尺寸严格对齐 `docs/ui-style-guide.md §三` 允许档位（`size-3.5`）。
 */
export function resolveAiIndexBadgePresentation(input: {
	item?: AiNodeIndexStatus;
	aiEnabled: boolean;
	hasTrigger: boolean;
	triggering?: boolean;
}): AiIndexBadgePresentation {
	const status = input.item?.status ?? "unindexed";
	const currentModelMatched = input.item?.currentModelMatched ?? false;

	let label = "未索引";
	let color: AiIndexBadgeColor = "default";
	let tooltipText = input.aiEnabled ? "尚未建立文档索引" : "AI 文档索引未启用";
	let iconKind: AiIndexBadgeIconKind = "sparkles";
	let iconClassName: string = AI_INDEX_BADGE_ICON_SIZE;
	let canTrigger = input.aiEnabled && input.hasTrigger;
	let actionLabel = "建立文档索引";

	if (status === "ready" && currentModelMatched) {
		label = "已索引";
		color = "success";
		tooltipText = `已就绪 · ${input.item?.chunkCount ?? 0} 个分块`;
		iconKind = "check";
		iconClassName = AI_INDEX_BADGE_ICON_SIZE;
		canTrigger = false;
	} else if (status === "ready" && !currentModelMatched) {
		label = "旧模型";
		color = "warning";
		tooltipText = "向量化模型已变更，需重新建立索引";
		iconKind = "alert";
		iconClassName = AI_INDEX_BADGE_ICON_SIZE;
		actionLabel = "重新建立索引";
	} else if (status === "pending") {
		label = "排队中";
		color = "accent";
		tooltipText = "已进入后台索引队列";
		iconKind = "clock";
		iconClassName = AI_INDEX_BADGE_ICON_SIZE;
		canTrigger = false;
	} else if (status === "indexing") {
		label = "索引中";
		color = "accent";
		tooltipText = "正在提取正文并生成向量";
		iconKind = "loader";
		iconClassName = `${AI_INDEX_BADGE_ICON_SIZE} animate-spin`;
		canTrigger = false;
	} else if (status === "failed") {
		label = "失败";
		color = "danger";
		tooltipText = input.item?.error || "文档解析或向量化失败";
		iconKind = "alert";
		iconClassName = AI_INDEX_BADGE_ICON_SIZE;
		actionLabel = "重试文档索引";
	} else if (status === "skipped") {
		label = "已跳过";
		color = "warning";
		tooltipText = input.item?.error || "文件不符合索引条件，已跳过";
		iconKind = "ban";
		iconClassName = AI_INDEX_BADGE_ICON_SIZE;
		actionLabel = "重新尝试索引";
	}

	const actionIconClassName = input.triggering
		? `${AI_INDEX_BADGE_ICON_SIZE} animate-spin`
		: AI_INDEX_BADGE_ICON_SIZE;

	return {
		label,
		color,
		tooltipText,
		iconKind,
		iconClassName,
		actionIconClassName,
		canTrigger,
		actionLabel,
	};
}
