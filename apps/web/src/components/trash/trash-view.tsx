"use client";

import { Alert, Button, SearchField, Skeleton, Tooltip } from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RotateCcw, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { DriveEmpty } from "@/components/drive/drive-empty";
import { FileGlyph } from "@/components/drive/file-icon";
import { SelectionCheckbox } from "@/components/drive/selection-checkbox";
import { api, errorMessage } from "@/lib/api";
import type { TrashNode } from "@/lib/api-types";
import { formatBytes, formatDateTime } from "@/lib/format";

import styles from "./trash-view.module.css";

function remainingDays(deletedAt: string) {
	const deleted = new Date(deletedAt).getTime();
	if (Number.isNaN(deleted)) {
		return 0;
	}
	const expire = deleted + 30 * 86400000;
	return Math.max(0, Math.ceil((expire - Date.now()) / 86400000));
}

export function TrashView() {
	const queryClient = useQueryClient();
	const [searchTerm, setSearchTerm] = useState("");
	const [query, setQuery] = useState("");
	const [sort, setSort] = useState<"deletedAt" | "name" | "size">("deletedAt");
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [conflictIds, setConflictIds] = useState<string[] | null>(null);
	const [deleteIds, setDeleteIds] = useState<string[] | null>(null);
	const [emptyOpen, setEmptyOpen] = useState(false);

	const trashQuery = useQuery({
		queryKey: ["trash", query, sort],
		queryFn: () =>
			api.trash.list({ query: query || undefined, sort, direction: "desc" }),
	});

	const items = trashQuery.data?.items ?? [];
	const allSelected =
		items.length > 0 && items.every((item) => selected.has(item.id));
	const someSelected = selected.size > 0 && !allSelected;

	const totalSize = useMemo(
		() => items.reduce((sum, item) => sum + item.size, 0),
		[items],
	);

	function invalidate() {
		void queryClient.invalidateQueries({ queryKey: ["trash"] });
		void queryClient.invalidateQueries({ queryKey: ["files"] });
		void queryClient.invalidateQueries({ queryKey: ["ai", "sessions"] });
		void queryClient.invalidateQueries({ queryKey: ["ai", "session"] });
		void queryClient.invalidateQueries({ queryKey: ["shares"] });
	}

	async function restore(ids: string[], conflict: "cancel" | "suffix") {
		try {
			const result = await api.trash.restore({ ids, conflict });
			if (result.restored.length > 0) {
				toast.success(`已恢复 ${result.restored.length} 项`);
			}
			if (result.failed.length > 0) {
				if (conflict === "cancel") {
					setConflictIds(result.failed.map((failure) => failure.id));
				} else {
					toast.error(
						`${result.failed.length} 项恢复失败：${result.failed[0]?.reason ?? ""}`,
					);
				}
			}
			setSelected(new Set());
			invalidate();
		} catch (error) {
			toast.error(errorMessage(error));
		}
	}

	async function deleteForever(ids: string[]) {
		try {
			const result = await api.trash.deleteForever({ ids });
			toast.success(`已永久删除 ${result.deleted} 项`);
			setSelected(new Set());
			invalidate();
		} catch (error) {
			toast.error(errorMessage(error));
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<h1>回收站</h1>
				<Button
					isDisabled={items.length === 0}
					onPress={() => setEmptyOpen(true)}
					variant="danger-soft"
				>
					<Trash2 className="size-4" />
					清空回收站
				</Button>
			</header>

			<div className={styles.toolbar}>
				<div className={styles.left}>
					<SelectionCheckbox
						ariaLabel="全选"
						checked={allSelected}
						indeterminate={someSelected}
						onChange={(value) =>
							setSelected(
								value ? new Set(items.map((item) => item.id)) : new Set(),
							)
						}
					/>
					{selected.size > 0 ? (
						<div className={styles.batch}>
							<span>已选 {selected.size} 项</span>
							<Button
								onPress={() => void restore([...selected], "cancel")}
								size="sm"
								variant="secondary"
							>
								恢复
							</Button>
							<Button
								onPress={() => setDeleteIds([...selected])}
								size="sm"
								variant="danger-soft"
							>
								永久删除
							</Button>
						</div>
					) : (
						<span className={styles.hint}>
							共 {items.length} 项 · {formatBytes(totalSize)}
						</span>
					)}
				</div>
				<div className={styles.right}>
					<SearchField
						aria-label="搜索回收站"
						className="w-[220px]"
						name="trash-search"
						onSubmit={(value) => setQuery(value.trim())}
						value={searchTerm}
						onChange={setSearchTerm}
					>
						<SearchField.Group>
							<SearchField.SearchIcon />
							<SearchField.Input placeholder="搜索回收站" />
							<SearchField.ClearButton />
						</SearchField.Group>
					</SearchField>
					<select
						aria-label="回收站排序"
						className={styles.nativeSelect}
						onChange={(event) => setSort(event.target.value as typeof sort)}
						value={sort}
					>
						<option value="deletedAt">按删除时间</option>
						<option value="name">按名称</option>
						<option value="size">按大小</option>
					</select>
				</div>
			</div>

			{trashQuery.isError ? (
				<Alert status="danger">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>无法加载回收站</Alert.Title>
						<Alert.Description>
							{errorMessage(trashQuery.error)}
						</Alert.Description>
					</Alert.Content>
				</Alert>
			) : trashQuery.isLoading ? (
				<div className={styles.loading} aria-busy="true">
					<Skeleton className="h-11 rounded-lg" />
					<Skeleton className="h-11 rounded-lg" />
					<Skeleton className="h-11 rounded-lg" />
				</div>
			) : items.length === 0 ? (
				<DriveEmpty
					description={
						query
							? "换一个关键词试试。"
							: "删除的文件和文件夹会暂时出现在这里。"
					}
					icon={<Trash2 className="size-7" strokeWidth={1.6} />}
					title={query ? "没有匹配的回收站项目" : "回收站是空的"}
				/>
			) : (
				<div className={styles.tableWrap}>
					<table className={styles.table}>
						<thead>
							<tr>
								<th aria-label="选择" className={styles.checkCell} />
								<th>名称</th>
								<th className={styles.numeric}>大小</th>
								<th>删除时间</th>
								<th>剩余</th>
								<th aria-label="操作" />
							</tr>
						</thead>
						<tbody>
							{items.map((item: TrashNode) => {
								const isSelected = selected.has(item.id);
								return (
									<tr
										className={isSelected ? styles.selected : undefined}
										key={item.id}
									>
										<td className={styles.checkCell}>
											<SelectionCheckbox
												ariaLabel={`选择 ${item.name}`}
												checked={isSelected}
												onChange={(value) =>
													setSelected((previous) => {
														const next = new Set(previous);
														if (value) {
															next.add(item.id);
														} else {
															next.delete(item.id);
														}
														return next;
													})
												}
											/>
										</td>
										<td>
											<div className={styles.name}>
												<FileGlyph node={item} />
												<span title={item.name}>{item.name}</span>
											</div>
										</td>
										<td className={styles.numeric}>
											{item.type === "folder" ? "—" : formatBytes(item.size)}
										</td>
										<td className={styles.muted}>
											{formatDateTime(item.deletedAt)}
										</td>
										<td>
											<span className={styles.days}>
												{remainingDays(item.deletedAt)} 天
											</span>
										</td>
										<td className={styles.actions}>
											<Tooltip>
												<Tooltip.Trigger>
													<Button
														isIconOnly
														aria-label="恢复"
														onPress={() => void restore([item.id], "cancel")}
														size="sm"
														variant="ghost"
													>
														<RotateCcw className="size-4" />
													</Button>
												</Tooltip.Trigger>
												<Tooltip.Content>恢复</Tooltip.Content>
											</Tooltip>
											<Tooltip>
												<Tooltip.Trigger>
													<Button
														isIconOnly
														aria-label="永久删除"
														onPress={() => setDeleteIds([item.id])}
														size="sm"
														variant="ghost"
													>
														<Trash2 className="text-danger size-4" />
													</Button>
												</Tooltip.Trigger>
												<Tooltip.Content>永久删除</Tooltip.Content>
											</Tooltip>
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}

			<ConfirmDialog
				description="检测到同名文件或原目录缺失。可以自动追加 (1)、(2) 等后缀后恢复，或取消本次恢复。"
				onConfirm={async () => {
					if (conflictIds) {
						await restore(conflictIds, "suffix");
					}
					setConflictIds(null);
				}}
				onOpenChange={(open) => {
					if (!open) {
						setConflictIds(null);
					}
				}}
				open={Boolean(conflictIds)}
				title="恢复遇到冲突"
				confirmLabel="追加后缀恢复"
			/>

			<ConfirmDialog
				danger
				description="永久删除后无法恢复，相关分享链接也会立即失效。确定继续吗？"
				onConfirm={async () => {
					if (deleteIds) {
						await deleteForever(deleteIds);
					}
					setDeleteIds(null);
				}}
				onOpenChange={(open) => {
					if (!open) {
						setDeleteIds(null);
					}
				}}
				open={Boolean(deleteIds)}
				title="永久删除"
				confirmLabel="永久删除"
			/>

			<ConfirmDialog
				danger
				description="清空回收站会永久删除全部项目，且无法恢复。"
				onConfirm={async () => {
					const result = await api.trash.empty();
					toast.success(`已永久删除 ${result.deleted} 项`);
					setSelected(new Set());
					invalidate();
				}}
				onOpenChange={setEmptyOpen}
				open={emptyOpen}
				title="清空回收站"
				confirmLabel="全部永久删除"
			/>
		</section>
	);
}
