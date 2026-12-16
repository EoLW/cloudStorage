"use client";

import { Chip, Tooltip } from "@heroui/react";
import {
	AlertCircle,
	Ban,
	CheckCircle2,
	Clock,
	Loader2,
	RotateCw,
	Sparkles,
} from "lucide-react";

import type { AiNodeIndexStatus } from "@/lib/api-types";

import styles from "./file-list.module.css";

export function AiIndexBadge({
	item,
	aiEnabled,
	triggering = false,
	compact = false,
	onTrigger,
}: {
	item?: AiNodeIndexStatus;
	aiEnabled: boolean;
	triggering?: boolean;
	compact?: boolean;
	onTrigger?: () => void;
}) {
	const status = item?.status ?? "unindexed";
	const currentModelMatched = item?.currentModelMatched ?? false;

	let label = "未索引";
	let color: "default" | "success" | "accent" | "warning" | "danger" =
		"default";
	let tooltipText = aiEnabled ? "尚未建立文档索引" : "AI 文档索引未启用";
	let icon: React.ReactNode = <Sparkles className="size-3.5" />;
	let canTrigger = aiEnabled && Boolean(onTrigger);
	let actionLabel = "建立文档索引";

	if (status === "ready" && currentModelMatched) {
		label = "已索引";
		color = "success";
		tooltipText = `已就绪 · ${item?.chunkCount ?? 0} 个分块`;
		icon = <CheckCircle2 className="size-3.5" />;
		canTrigger = false;
	} else if (status === "ready" && !currentModelMatched) {
		label = "旧模型";
		color = "warning";
		tooltipText = "向量化模型已变更，需重新建立索引";
		icon = <AlertCircle className="size-3.5" />;
		actionLabel = "重新建立索引";
	} else if (status === "pending") {
		label = "排队中";
		color = "accent";
		tooltipText = "已进入后台索引队列";
		icon = <Clock className="size-3.5" />;
		canTrigger = false;
	} else if (status === "indexing") {
		label = "索引中";
		color = "accent";
		tooltipText = "正在提取正文并生成向量";
		icon = <Loader2 className="size-3.5 animate-spin" />;
		canTrigger = false;
	} else if (status === "failed") {
		label = "失败";
		color = "danger";
		tooltipText = item?.error || "文档解析或向量化失败";
		icon = <AlertCircle className="size-3.5" />;
		actionLabel = "重试文档索引";
	} else if (status === "skipped") {
		label = "已跳过";
		color = "warning";
		tooltipText = item?.error || "文件不符合索引条件，已跳过";
		icon = <Ban className="size-3.5" />;
		actionLabel = "重新尝试索引";
	}

	return (
		<div className={styles.indexBadgeWrap}>
			<Tooltip delay={150}>
				<Tooltip.Trigger>
					<span className={styles.indexChipTrigger}>
						<Chip color={color} size="sm" variant="soft">
							{icon}
							<span>{label}</span>
						</Chip>
					</span>
				</Tooltip.Trigger>
				<Tooltip.Content className="max-w-xs break-words">
					{tooltipText}
				</Tooltip.Content>
			</Tooltip>
			{!compact && canTrigger ? (
				<Tooltip delay={150}>
					<Tooltip.Trigger>
						<button
							aria-label={actionLabel}
							className={styles.indexActionButton}
							disabled={triggering}
							onClick={(event) => {
								event.stopPropagation();
								onTrigger?.();
							}}
							type="button"
						>
							<RotateCw
								className={`size-3.5 ${triggering ? "animate-spin" : ""}`}
							/>
						</button>
					</Tooltip.Trigger>
					<Tooltip.Content>{actionLabel}</Tooltip.Content>
				</Tooltip>
			) : null}
		</div>
	);
}
