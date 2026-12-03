"use client";

import { Button, ProgressBar, Tooltip } from "@heroui/react";
import {
	ChevronDown,
	ChevronUp,
	CirclePause,
	CirclePlay,
	FolderUp,
	RotateCcw,
	Square,
	Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { FileKindIcon } from "@/components/drive/file-icon";
import {
	formatBytes,
	formatEta,
	formatPercent,
	formatSpeed,
} from "@/lib/format";
import styles from "./upload-panel.module.css";
import {
	type UploadItem,
	type UploadItemStatus,
	useUploads,
} from "./upload-provider";

const STATUS_LABEL: Record<UploadItemStatus, string> = {
	queued: "排队中",
	uploading: "上传中",
	paused: "已暂停",
	resuming: "正在继续",
	processing: "处理中",
	completed: "已完成",
	failed: "失败",
	cancelled: "已取消",
	"needs-file": "请重新选择原文件",
	waiting: "其他标签页上传中",
};

function RowActions({ item }: { item: UploadItem }) {
	const { pause, resume, cancel, replaceFile } = useUploads();
	const inputRef = useRef<HTMLInputElement>(null);
	const [pendingId, setPendingId] = useState<string | null>(null);

	const active =
		item.status === "uploading" ||
		item.status === "queued" ||
		item.status === "resuming" ||
		item.status === "processing";

	return (
		<div className={styles.rowActions}>
			<input
				hidden
				onChange={(event) => {
					const file = event.target.files?.[0];
					if (file && pendingId) {
						void replaceFile(pendingId, file);
					}
					setPendingId(null);
					event.target.value = "";
				}}
				ref={inputRef}
				type="file"
			/>
			{item.status === "completed" ? null : item.status === "needs-file" ? (
				<>
					<Button
						onPress={() => void resume(item.id)}
						size="sm"
						variant="secondary"
					>
						继续
					</Button>
					<Button
						onPress={() => {
							setPendingId(item.id);
							inputRef.current?.click();
						}}
						size="sm"
						variant="ghost"
					>
						重新选择
					</Button>
				</>
			) : item.status === "failed" || item.status === "waiting" ? (
				<Tooltip>
					<Tooltip.Trigger>
						<Button
							isIconOnly
							aria-label="重试"
							onPress={() => void resume(item.id)}
							size="sm"
							variant="ghost"
						>
							<RotateCcw className="size-4" />
						</Button>
					</Tooltip.Trigger>
					<Tooltip.Content>重试</Tooltip.Content>
				</Tooltip>
			) : active ? (
				<Tooltip>
					<Tooltip.Trigger>
						<Button
							isIconOnly
							aria-label="暂停上传"
							onPress={() => void pause(item.id)}
							size="sm"
							variant="ghost"
						>
							<CirclePause className="size-4" />
						</Button>
					</Tooltip.Trigger>
					<Tooltip.Content>暂停</Tooltip.Content>
				</Tooltip>
			) : item.status === "paused" ? (
				<Tooltip>
					<Tooltip.Trigger>
						<Button
							isIconOnly
							aria-label="继续上传"
							onPress={() => void resume(item.id)}
							size="sm"
							variant="ghost"
						>
							<CirclePlay className="size-4" />
						</Button>
					</Tooltip.Trigger>
					<Tooltip.Content>继续</Tooltip.Content>
				</Tooltip>
			) : null}
			{item.status === "completed" ? null : (
				<Tooltip>
					<Tooltip.Trigger>
						<Button
							isIconOnly
							aria-label="停止并移除任务"
							onPress={() => void cancel(item.id)}
							size="sm"
							variant="ghost"
						>
							<Square className="size-3.5" />
						</Button>
					</Tooltip.Trigger>
					<Tooltip.Content>停止</Tooltip.Content>
				</Tooltip>
			)}
		</div>
	);
}

export function UploadPanel() {
	const { items, overall, pauseAll, resumeAll, cancelAll, clearFinished } =
		useUploads();
	const [collapsed, setCollapsed] = useState(false);
	const [announcement, setAnnouncement] = useState("");
	const lastAnnouncement = useRef("");

	useEffect(() => {
		if (items.length === 0) {
			return;
		}
		const timer = setInterval(() => {
			const active = items.filter((item) =>
				["uploading", "queued", "resuming"].includes(item.status),
			);
			const failed = items.filter((item) => item.status === "failed").length;
			const next =
				active.length > 0
					? `${active.length} 个文件正在上传，整体 ${formatPercent(overall.progress)}`
					: failed > 0
						? `${failed} 个文件上传失败`
						: "上传队列已完成";
			if (next !== lastAnnouncement.current) {
				lastAnnouncement.current = next;
				setAnnouncement(next);
			}
		}, 4000);
		return () => clearInterval(timer);
	}, [items, overall.progress]);

	if (items.length === 0) {
		return null;
	}

	const pending = items.filter((item) => item.status !== "completed").length;
	const allDone = pending === 0;

	return (
		<section
			aria-label="上传队列"
			className={`${styles.panel} ${collapsed ? styles.panelCollapsed : ""}`}
		>
			<div className={styles.header}>
				<div className={styles.headerTop}>
					<span className={styles.headerIcon}>
						<FolderUp className="size-4" />
					</span>
					<div className={styles.headerInfo}>
						<strong>{allDone ? "上传完成" : "上传队列"}</strong>
						<span>
							{overall.completed}/{items.length} 个文件 ·{" "}
							{formatPercent(overall.progress)}
							{overall.active > 0 ? ` · ${formatSpeed(overall.speed)}` : ""}
						</span>
					</div>
					<div className={styles.headerActions}>
						{!allDone ? (
							<>
								<Tooltip>
									<Tooltip.Trigger>
										<Button
											isIconOnly
											aria-label="暂停全部"
											onPress={() => void pauseAll()}
											size="sm"
											variant="ghost"
										>
											<CirclePause className="size-4" />
										</Button>
									</Tooltip.Trigger>
									<Tooltip.Content>暂停全部</Tooltip.Content>
								</Tooltip>
								<Tooltip>
									<Tooltip.Trigger>
										<Button
											isIconOnly
											aria-label="继续全部"
											onPress={() => void resumeAll()}
											size="sm"
											variant="ghost"
										>
											<CirclePlay className="size-4" />
										</Button>
									</Tooltip.Trigger>
									<Tooltip.Content>继续全部</Tooltip.Content>
								</Tooltip>
								<Tooltip>
									<Tooltip.Trigger>
										<Button
											isIconOnly
											aria-label="停止全部"
											onPress={() => void cancelAll()}
											size="sm"
											variant="ghost"
										>
											<Square className="size-3.5" />
										</Button>
									</Tooltip.Trigger>
									<Tooltip.Content>停止全部</Tooltip.Content>
								</Tooltip>
							</>
						) : (
							<Tooltip>
								<Tooltip.Trigger>
									<Button
										isIconOnly
										aria-label="清除已完成"
										onPress={clearFinished}
										size="sm"
										variant="ghost"
									>
										<Trash2 className="size-4" />
									</Button>
								</Tooltip.Trigger>
								<Tooltip.Content>清除已完成</Tooltip.Content>
							</Tooltip>
						)}
						<Button
							isIconOnly
							aria-label={collapsed ? "展开上传面板" : "折叠上传面板"}
							onPress={() => setCollapsed((current) => !current)}
							size="sm"
							variant="ghost"
						>
							{collapsed ? (
								<ChevronUp className="size-4" />
							) : (
								<ChevronDown className="size-4" />
							)}
						</Button>
					</div>
				</div>
				<ProgressBar
					aria-label="整体上传进度"
					className={styles.overallProgress}
					size="sm"
					value={overall.progress}
				>
					<ProgressBar.Track>
						<ProgressBar.Fill />
					</ProgressBar.Track>
				</ProgressBar>
			</div>

			{!collapsed ? (
				<ul className={styles.list}>
					{items.map((item) => {
						const percent =
							item.size > 0 ? (item.uploadedBytes / item.size) * 100 : 0;
						return (
							<li className={styles.item} key={item.id}>
								<FileKindIcon
									className="size-5 shrink-0"
									node={{
										name: item.name,
										extension: null,
										type: "file",
										mimeType: null,
									}}
								/>
								<div className={styles.itemBody}>
									<div className={styles.itemTop}>
										<span
											className={styles.itemName}
											title={item.relativePath ?? item.name}
										>
											{item.name}
										</span>
										<span className={styles.itemStatus}>
											{item.status === "completed"
												? "已完成"
												: STATUS_LABEL[item.status]}
										</span>
									</div>
									{item.relativePath && item.relativePath !== item.name ? (
										<span className={styles.itemPath}>{item.relativePath}</span>
									) : null}
									<ProgressBar
										aria-label={`${item.name} 上传进度`}
										className={styles.itemProgress}
										size="sm"
										value={percent}
									>
										<ProgressBar.Track>
											<ProgressBar.Fill />
										</ProgressBar.Track>
									</ProgressBar>
									<div className={styles.itemMeta}>
										<span>
											{formatBytes(item.uploadedBytes)} /{" "}
											{formatBytes(item.size)}
										</span>
										{item.status === "uploading" ? (
											<span>
												{formatSpeed(item.speed)} · 剩余{" "}
												{formatEta(item.size - item.uploadedBytes, item.speed)}
											</span>
										) : item.error ? (
											<span className={styles.itemError}>{item.error}</span>
										) : null}
									</div>
								</div>
								<RowActions item={item} />
							</li>
						);
					})}
				</ul>
			) : null}

			<p aria-live="polite" className="sr-only" role="status">
				{announcement}
			</p>
		</section>
	);
}
