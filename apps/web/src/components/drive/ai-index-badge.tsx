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

import {
	type AiIndexBadgeIconKind,
	resolveAiIndexBadgePresentation,
} from "@/lib/ai-index-badge-presentation";
import type { AiNodeIndexStatus } from "@/lib/api-types";

import styles from "./file-list.module.css";

function renderStatusIcon(
	kind: AiIndexBadgeIconKind,
	className: string,
): React.ReactNode {
	switch (kind) {
		case "check":
			return <CheckCircle2 className={className} />;
		case "alert":
			return <AlertCircle className={className} />;
		case "clock":
			return <Clock className={className} />;
		case "loader":
			return <Loader2 className={className} />;
		case "ban":
			return <Ban className={className} />;
		default:
			return <Sparkles className={className} />;
	}
}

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
	const presentation = resolveAiIndexBadgePresentation({
		item,
		aiEnabled,
		hasTrigger: Boolean(onTrigger),
		triggering,
	});

	return (
		<div className={styles.indexBadgeWrap}>
			<Tooltip delay={150}>
				<Tooltip.Trigger>
					<span className={styles.indexChipTrigger}>
						<Chip color={presentation.color} size="sm" variant="soft">
							{renderStatusIcon(
								presentation.iconKind,
								presentation.iconClassName,
							)}
							<span>{presentation.label}</span>
						</Chip>
					</span>
				</Tooltip.Trigger>
				<Tooltip.Content className="max-w-xs break-words">
					{presentation.tooltipText}
				</Tooltip.Content>
			</Tooltip>
			{!compact && presentation.canTrigger ? (
				<Tooltip delay={150}>
					<Tooltip.Trigger>
						<button
							aria-label={presentation.actionLabel}
							className={styles.indexActionButton}
							disabled={triggering}
							onClick={(event) => {
								event.stopPropagation();
								onTrigger?.();
							}}
							type="button"
						>
							<RotateCw className={presentation.actionIconClassName} />
						</button>
					</Tooltip.Trigger>
					<Tooltip.Content>{presentation.actionLabel}</Tooltip.Content>
				</Tooltip>
			) : null}
		</div>
	);
}
