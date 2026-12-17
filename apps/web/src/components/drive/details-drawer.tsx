"use client";

import { Button, Chip, Drawer, Separator, Skeleton } from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Download,
	MessageSquareText,
	RotateCw,
	Star,
	StarOff,
} from "lucide-react";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { toast } from "sonner";

import { useAiChat } from "@/components/ai/ai-chat-provider";
import { AiIndexBadge } from "@/components/drive/ai-index-badge";
import { FileGlyph } from "@/components/drive/file-icon";
import { api, downloadUrl, errorMessage, folderZipUrl } from "@/lib/api";
import { isAiIndexableFile } from "@/lib/file-kinds";
import { formatBytes, formatDateTime } from "@/lib/format";

import styles from "./details-drawer.module.css";

function Field({ label, value }: { label: string; value: React.ReactNode }) {
	return (
		<div className={styles.field}>
			<span>{label}</span>
			<strong>{value}</strong>
		</div>
	);
}

export function DetailsDrawer({
	nodeId,
	open,
	onOpenChange,
}: {
	nodeId: string | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const pathname = usePathname();
	const queryClient = useQueryClient();
	const { askInScope } = useAiChat();
	const isFilesPage = pathname === "/files";
	const [triggeringIndex, setTriggeringIndex] = useState(false);
	const detailQuery = useQuery({
		queryKey: ["files", "detail", nodeId],
		queryFn: () => api.files.get({ id: nodeId as string }),
		enabled: open && Boolean(nodeId),
	});

	const detail = detailQuery.data;
	const indexable = Boolean(detail && isAiIndexableFile(detail.node));
	const aiStatusQuery = useQuery({
		queryKey: ["ai", "index-status", "detail", nodeId],
		queryFn: () => api.ai.getIndexStatus({ nodeIds: [nodeId as string] }),
		enabled: open && Boolean(nodeId) && indexable,
		refetchInterval: (query) => {
			const item = nodeId ? query.state.data?.items[nodeId] : undefined;
			return item?.status === "pending" || item?.status === "indexing"
				? 4000
				: false;
		},
		retry: false,
	});
	const aiEnabled = aiStatusQuery.data?.summary.enabled ?? false;
	const aiStatusItem = nodeId ? aiStatusQuery.data?.items[nodeId] : undefined;

	async function triggerIndex() {
		if (!detail) return;
		setTriggeringIndex(true);
		try {
			const result = await api.ai.indexNode({ nodeId: detail.node.id });
			toast.success(
				result.enqueued
					? "已加入文档索引队列"
					: result.status === "ready"
						? "文档索引已就绪"
						: "正在建立文档索引",
			);
			await queryClient.invalidateQueries({ queryKey: ["ai", "index-status"] });
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			setTriggeringIndex(false);
		}
	}

	async function toggleFavorite() {
		if (!detail) {
			return;
		}
		try {
			await api.favorites.toggle({ nodeId: detail.node.id });
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: ["files"] }),
				queryClient.invalidateQueries({ queryKey: ["favorites"] }),
				queryClient.invalidateQueries({
					queryKey: ["files", "detail", nodeId],
				}),
			]);
			toast.success(detail.node.isFavorite ? "已取消收藏" : "已加入收藏");
		} catch (error) {
			toast.error(errorMessage(error));
		}
	}

	return (
		<Drawer.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Drawer.Content placement="right">
				<Drawer.Dialog className="w-[min(420px,92vw)]">
					<Drawer.CloseTrigger />
					<Drawer.Header>
						<Drawer.Heading>文件详情</Drawer.Heading>
					</Drawer.Header>
					<Drawer.Body>
						{detailQuery.isLoading ? (
							<div className="flex flex-col gap-3" aria-busy="true">
								<Skeleton className="h-14 rounded-xl" />
								<Skeleton className="h-4 w-2/3 rounded" />
								<Skeleton className="h-4 w-1/2 rounded" />
								<Skeleton className="h-24 rounded-xl" />
							</div>
						) : detailQuery.isError ? (
							<p className="text-danger text-sm">无法加载文件详情。</p>
						) : detail ? (
							<div className="flex flex-col gap-4">
								<div className={styles.identity}>
									<FileGlyph node={detail.node} size="lg" />
									<div>
										<strong title={detail.node.name}>{detail.node.name}</strong>
										<span>
											{detail.node.type === "folder"
												? "文件夹"
												: detail.node.extension?.toUpperCase() || "文件"}
										</span>
									</div>
									<Button
										isIconOnly
										aria-label={detail.node.isFavorite ? "取消收藏" : "收藏"}
										onPress={() => void toggleFavorite()}
										size="sm"
										variant="ghost"
									>
										{detail.node.isFavorite ? (
											<Star className="size-4 fill-amber-400 text-amber-500" />
										) : (
											<StarOff className="size-4" />
										)}
									</Button>
								</div>

								<div className={styles.fields}>
									<Field
										label="类型"
										value={
											detail.node.type === "folder"
												? "文件夹"
												: detail.node.mimeType || "未知"
										}
									/>
									<Field
										label="大小"
										value={
											detail.node.type === "folder"
												? "—"
												: formatBytes(detail.node.size)
										}
									/>
									<Field
										label="创建时间"
										value={formatDateTime(detail.node.createdAt)}
									/>
									<Field
										label="修改时间"
										value={formatDateTime(detail.node.updatedAt)}
									/>
									<Field
										label="创建者"
										value={detail.node.createdByName || "—"}
									/>
									<Field
										label="最后修改"
										value={detail.node.updatedByName || "—"}
									/>
									<Field
										label="校验和"
										value={
											<code className={styles.mono}>
												{detail.node.checksum || "—"}
											</code>
										}
									/>
									<Field
										label="当前存储"
										value={detail.node.storageConnectionName || "—"}
									/>
									<Field label="分享链接" value={`${detail.shareCount} 个`} />
									{indexable && (aiEnabled || aiStatusItem) ? (
										<Field
											label="文档索引"
											value={
												<AiIndexBadge
													aiEnabled={aiEnabled}
													compact
													item={aiStatusItem}
												/>
											}
										/>
									) : null}
									{indexable &&
									(aiStatusItem?.status === "failed" ||
										aiStatusItem?.status === "skipped") &&
									aiStatusItem.error ? (
										<Field label="索引说明" value={aiStatusItem.error} />
									) : null}
									{detail.node.type === "folder" ? (
										<Field
											label="子项数量"
											value={detail.node.childCount ?? "—"}
										/>
									) : null}
								</div>

								{indexable &&
								aiEnabled &&
								aiStatusItem?.status !== "pending" &&
								aiStatusItem?.status !== "indexing" &&
								!(
									aiStatusItem?.status === "ready" &&
									aiStatusItem.currentModelMatched
								) ? (
									<Button
										fullWidth
										isPending={triggeringIndex}
										onPress={() => void triggerIndex()}
										size="sm"
										variant="tertiary"
									>
										<RotateCw className="size-3.5" />
										{aiStatusItem?.status === "failed"
											? "重试文档索引"
											: "建立文档索引"}
									</Button>
								) : null}

								<Separator />

								<div className={styles.placements}>
									<div className={styles.sectionTitle}>存储副本</div>
									{detail.placements.length === 0 ? (
										<p className="text-muted text-xs">暂无对象位置记录。</p>
									) : (
										detail.placements.map((placement) => (
											<div className={styles.placement} key={placement.id}>
												<div>
													<strong>{placement.connectionName}</strong>
													<span>{placement.connectionType.toUpperCase()}</span>
												</div>
												<Chip size="sm" variant="soft">
													{placement.status}
												</Chip>
												<small>{formatBytes(placement.size)}</small>
											</div>
										))
									)}
								</div>

								{isFilesPage ? (
									<Button
										fullWidth
										onPress={() => {
											askInScope({
												scopeType:
													detail.node.type === "folder" ? "folder" : "file",
												scopeNodeId: detail.node.id,
												scopeNodeName: detail.node.name,
											});
										}}
										size="sm"
										variant="tertiary"
									>
										<MessageSquareText className="size-4" />
										在此范围提问
									</Button>
								) : null}

								<Button
									fullWidth
									onPress={() => {
										const anchor = document.createElement("a");
										anchor.href =
											detail.node.type === "folder"
												? folderZipUrl(detail.node.id)
												: downloadUrl(detail.node.id);
										anchor.rel = "noopener";
										anchor.click();
									}}
									variant="secondary"
								>
									<Download className="size-4" />
									{detail.node.type === "folder"
										? "下载文件夹 ZIP"
										: "下载文件"}
								</Button>
							</div>
						) : null}
					</Drawer.Body>
				</Drawer.Dialog>
			</Drawer.Content>
		</Drawer.Backdrop>
	);
}
