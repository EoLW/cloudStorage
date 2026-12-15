"use client";

import { Button, ProgressBar, Tooltip } from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, RotateCcw, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { toast } from "sonner";

import { api, errorMessage } from "@/lib/api";
import type { ArchiveTaskInfo } from "@/lib/api-types";
import { formatPercent } from "@/lib/format";

import styles from "./archive-tasks.module.css";

const ACTIVE = new Set(["queued", "running"]);

export function ArchiveTasks() {
	const queryClient = useQueryClient();
	const previousStatus = useRef(new Map<string, string>());
	const hasLoaded = useRef(false);

	const archiveQuery = useQuery({
		queryKey: ["archives"],
		queryFn: () => api.archives.list(),
		refetchInterval: (query) => {
			const items = query.state.data?.items ?? [];
			return items.some((item) => ACTIVE.has(item.status)) ? 2500 : false;
		},
		retry: false,
	});

	const allItems = archiveQuery.data?.items ?? [];
	const items = [
		...allItems.filter((item) => ACTIVE.has(item.status)),
		...allItems.filter((item) => item.status === "failed").slice(-3),
	];

	useEffect(() => {
		const items = archiveQuery.data?.items;
		if (!items) return;
		// 首次加载只记录既有任务；之后新出现的任务即使首次观测时已是终态
		// （任务在下次轮询前完成/失败），也要提示并刷新列表。
		const firstLoad = !hasLoaded.current;
		hasLoaded.current = true;
		for (const item of items) {
			const before = previousStatus.current.get(item.id);
			previousStatus.current.set(item.id, item.status);
			if (firstLoad || before === item.status) continue;
			if (item.status === "completed") {
				toast.success(item.type === "zip" ? "压缩完成" : "解压完成");
				void queryClient.invalidateQueries({ queryKey: ["files"] });
			}
			if (item.status === "failed") {
				toast.error(`${item.name} 处理失败：${item.error ?? "未知错误"}`);
			}
		}
	}, [archiveQuery.data, queryClient]);

	if (items.length === 0) {
		return null;
	}

	return (
		<div className={styles.strip} role="status" aria-live="polite">
			{items.map((item: ArchiveTaskInfo) => (
				<div className={styles.item} key={item.id}>
					<Archive className="text-muted size-4" />
					<span className={styles.name} title={item.name}>
						{item.name}
					</span>
					<span className={styles.status}>
						{item.status === "failed" ? (
							<span className="text-danger">{item.error ?? "失败"}</span>
						) : (
							`${item.type === "zip" ? "压缩" : "解压"} ${formatPercent(item.progress)}`
						)}
					</span>
					{item.status !== "failed" ? (
						<ProgressBar
							aria-label={`${item.name} 进度`}
							className={styles.progress}
							size="sm"
							value={item.progress}
						>
							<ProgressBar.Track>
								<ProgressBar.Fill />
							</ProgressBar.Track>
						</ProgressBar>
					) : null}
					<div className={styles.actions}>
						{item.status === "failed" ? (
							<Tooltip>
								<Tooltip.Trigger>
									<Button
										isIconOnly
										aria-label="重试任务"
										onPress={async () => {
											try {
												await api.archives.retry({ id: item.id });
												void archiveQuery.refetch();
											} catch (error) {
												toast.error(errorMessage(error));
											}
										}}
										size="sm"
										variant="ghost"
									>
										<RotateCcw className="size-3.5" />
									</Button>
								</Tooltip.Trigger>
								<Tooltip.Content>重试</Tooltip.Content>
							</Tooltip>
						) : (
							<Tooltip>
								<Tooltip.Trigger>
									<Button
										isIconOnly
										aria-label="取消任务"
										onPress={async () => {
											try {
												await api.archives.cancel({ id: item.id });
												void archiveQuery.refetch();
											} catch (error) {
												toast.error(errorMessage(error));
											}
										}}
										size="sm"
										variant="ghost"
									>
										<X className="size-3.5" />
									</Button>
								</Tooltip.Trigger>
								<Tooltip.Content>取消</Tooltip.Content>
							</Tooltip>
						)}
					</div>
				</div>
			))}
		</div>
	);
}
