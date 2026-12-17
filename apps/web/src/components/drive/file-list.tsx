"use client";

import { Skeleton } from "@heroui/react";
import { EllipsisVertical, Star } from "lucide-react";
import { useState } from "react";

import type { AiNodeIndexStatus, FileNode } from "@/lib/api-types";
import { isAiIndexableFile } from "@/lib/file-kinds";
import { formatBytes, formatDateTime } from "@/lib/format";

import { AiIndexBadge } from "./ai-index-badge";
import { FileGlyph } from "./file-icon";
import styles from "./file-list.module.css";
import { SelectionCheckbox } from "./selection-checkbox";

export type FileListView = "list" | "grid";

export function FileList({
	items,
	view,
	selected,
	loading,
	readOnly = false,
	emptyState,
	aiIndexEnabled = false,
	aiIndexItems,
	aiIndexingNodeIds,
	onTriggerAiIndex,
	onToggleSelect,
	onOpen,
	onContextMenu,
	onMoveDrop,
	onUploadDrop,
	dragIdsFor,
}: {
	items: FileNode[];
	view: FileListView;
	selected: Set<string>;
	loading?: boolean;
	readOnly?: boolean;
	emptyState?: React.ReactNode;
	aiIndexEnabled?: boolean;
	aiIndexItems?: Record<string, AiNodeIndexStatus>;
	aiIndexingNodeIds?: Set<string>;
	onTriggerAiIndex?: (node: FileNode) => void;
	onToggleSelect: (id: string, selected: boolean) => void;
	onOpen: (node: FileNode) => void;
	onContextMenu: (node: FileNode, event: React.MouseEvent) => void;
	onMoveDrop?: (folder: FileNode, ids: string[]) => void;
	onUploadDrop?: (folder: FileNode, event: React.DragEvent) => void;
	dragIdsFor?: (node: FileNode) => string[];
}) {
	const [dragOverId, setDragOverId] = useState<string | null>(null);
	const hasAnyIndexedRecord = Boolean(
		aiIndexItems &&
			Object.values(aiIndexItems).some((item) => item.status !== "unindexed"),
	);
	const showAiIndexColumn = aiIndexEnabled || hasAnyIndexedRecord;

	function handleDragStart(event: React.DragEvent, node: FileNode) {
		if (readOnly) {
			event.preventDefault();
			return;
		}
		const ids = dragIdsFor ? dragIdsFor(node) : [node.id];
		event.dataTransfer.setData(
			"application/x-drive-nodes",
			JSON.stringify(ids),
		);
		event.dataTransfer.setData("text/plain", node.name);
		event.dataTransfer.effectAllowed = "move";
	}

	function handleDrop(event: React.DragEvent, folder: FileNode) {
		event.preventDefault();
		event.stopPropagation();
		setDragOverId(null);
		const payload = event.dataTransfer.getData("application/x-drive-nodes");
		if (payload) {
			try {
				const ids = JSON.parse(payload) as string[];
				onMoveDrop?.(folder, ids);
			} catch {
				// 忽略非法拖拽数据。
			}
			return;
		}
		if (event.dataTransfer.files.length > 0) {
			onUploadDrop?.(folder, event);
		}
	}

	if (loading) {
		return (
			<div className={styles.skeletonList} aria-busy="true">
				{Array.from({ length: 7 }).map((_, index) => (
					<div className={styles.skeletonRow} key={index}>
						<Skeleton className="size-4 rounded" />
						<Skeleton className="size-9 rounded-lg" />
						<div className="flex flex-1 flex-col gap-2">
							<Skeleton className="h-3 w-1/3 rounded" />
							<Skeleton className="h-2.5 w-1/5 rounded" />
						</div>
						<Skeleton className="h-3 w-16 rounded" />
					</div>
				))}
			</div>
		);
	}

	if (items.length === 0) {
		return <>{emptyState}</>;
	}

	if (view === "grid") {
		return (
			<ul className={styles.grid}>
				{items.map((node) => {
					const isSelected = selected.has(node.id);
					return (
						// biome-ignore lint/a11y/useKeyWithClickEvents: 复选框已提供键盘选择
						<li
							className={`${styles.card} ${isSelected ? styles.cardSelected : ""} ${
								dragOverId === node.id ? styles.cardDragOver : ""
							}`}
							draggable={!readOnly}
							key={node.id}
							onClick={() => onToggleSelect(node.id, !isSelected)}
							onContextMenu={(event) => onContextMenu(node, event)}
							onDoubleClick={() => onOpen(node)}
							onDragEnd={() => setDragOverId(null)}
							onDragLeave={() => setDragOverId(null)}
							onDragOver={(event) => {
								if (node.type === "folder" && !readOnly) {
									event.preventDefault();
									setDragOverId(node.id);
								}
							}}
							onDragStart={(event) => handleDragStart(event, node)}
							onDrop={(event) => handleDrop(event, node)}
						>
							<div className={styles.cardTop}>
								{/* biome-ignore lint/a11y/noStaticElementInteractions: 阻止点击复选框时触发行选择 */}
								{/* biome-ignore lint/a11y/useKeyWithClickEvents: 复选框自身可键盘操作 */}
								<span onClick={(event) => event.stopPropagation()}>
									<SelectionCheckbox
										ariaLabel={`选择 ${node.name}`}
										checked={isSelected}
										onChange={(value) => onToggleSelect(node.id, value)}
									/>
								</span>
								<button
									aria-label={`${node.name} 的操作`}
									className={styles.iconButton}
									onClick={(event) => {
										event.stopPropagation();
										const rect = event.currentTarget.getBoundingClientRect();
										onContextMenu(node, {
											...event,
											clientX: rect.right,
											clientY: rect.bottom,
											preventDefault: () => event.preventDefault(),
											stopPropagation: () => event.stopPropagation(),
										} as React.MouseEvent);
									}}
									type="button"
								>
									<EllipsisVertical className="size-4" />
								</button>
							</div>
							<button
								className={styles.cardOpen}
								onClick={(event) => {
									event.stopPropagation();
									onOpen(node);
								}}
								type="button"
							>
								<FileGlyph node={node} size="lg" />
								<span className={styles.cardName} title={node.name}>
									{node.name}
								</span>
							</button>
							<div className={styles.cardMeta}>
								<span>
									{node.type === "folder" ? "文件夹" : formatBytes(node.size)}
								</span>
								{node.isFavorite ? (
									<Star className="size-3.5 fill-amber-400 text-amber-500" />
								) : null}
							</div>
							{showAiIndexColumn && isAiIndexableFile(node) ? (
								<div className={styles.cardMeta}>
									<AiIndexBadge
										aiEnabled={aiIndexEnabled}
										compact
										item={aiIndexItems?.[node.id]}
										onTrigger={
											onTriggerAiIndex
												? () => onTriggerAiIndex(node)
												: undefined
										}
										triggering={aiIndexingNodeIds?.has(node.id)}
									/>
								</div>
							) : null}
						</li>
					);
				})}
			</ul>
		);
	}

	return (
		<div className={styles.tableWrap}>
			<table className={styles.table}>
				<thead>
					<tr>
						<th className={styles.selectCell} aria-label="选择" />
						<th>名称</th>
						<th className={styles.colType}>类型</th>
						{showAiIndexColumn ? (
							<th className={styles.colIndex}>文档索引</th>
						) : null}
						<th className={styles.colSize}>大小</th>
						<th className={styles.colTime}>修改时间</th>
						<th className={styles.colUser}>修改者</th>
						<th className={styles.actionCell} aria-label="操作" />
					</tr>
				</thead>
				<tbody>
					{items.map((node) => {
						const isSelected = selected.has(node.id);
						return (
							<tr
								className={`${styles.row} ${isSelected ? styles.rowSelected : ""} ${
									dragOverId === node.id ? styles.rowDragOver : ""
								}`}
								draggable={!readOnly}
								key={node.id}
								onClick={() => onToggleSelect(node.id, !isSelected)}
								onContextMenu={(event) => onContextMenu(node, event)}
								onDoubleClick={() => onOpen(node)}
								onDragEnd={() => setDragOverId(null)}
								onDragLeave={() => setDragOverId(null)}
								onDragOver={(event) => {
									if (node.type === "folder" && !readOnly) {
										event.preventDefault();
										setDragOverId(node.id);
									}
								}}
								onDragStart={(event) => handleDragStart(event, node)}
								onDrop={(event) => handleDrop(event, node)}
							>
								{/* biome-ignore lint/a11y/useKeyWithClickEvents: 复选框自身可键盘操作 */}
								<td
									className={styles.selectCell}
									onClick={(event) => event.stopPropagation()}
								>
									<SelectionCheckbox
										ariaLabel={`选择 ${node.name}`}
										checked={isSelected}
										onChange={(value) => onToggleSelect(node.id, value)}
									/>
								</td>
								<td>
									<button
										className={styles.nameButton}
										onClick={(event) => {
											event.stopPropagation();
											onOpen(node);
										}}
										type="button"
									>
										<FileGlyph node={node} />
										<span className={styles.nameText}>
											<span title={node.name}>{node.name}</span>
											{node.isFavorite ? (
												<Star className="size-3 fill-amber-400 text-amber-500" />
											) : null}
										</span>
									</button>
								</td>
								<td className={styles.colType}>
									{node.type === "folder"
										? "文件夹"
										: node.extension?.toUpperCase() || "—"}
								</td>
								{showAiIndexColumn ? (
									<td className={styles.colIndex}>
										{isAiIndexableFile(node) ? (
											<AiIndexBadge
												aiEnabled={aiIndexEnabled}
												item={aiIndexItems?.[node.id]}
												onTrigger={
													onTriggerAiIndex
														? () => onTriggerAiIndex(node)
														: undefined
												}
												triggering={aiIndexingNodeIds?.has(node.id)}
											/>
										) : (
											"—"
										)}
									</td>
								) : null}
								<td className={styles.colSize}>
									{node.type === "folder" ? "—" : formatBytes(node.size)}
								</td>
								<td className={styles.colTime}>
									{formatDateTime(node.updatedAt)}
								</td>
								<td className={styles.colUser}>{node.updatedByName || "—"}</td>
								<td className={styles.actionCell}>
									<button
										aria-label={`${node.name} 的操作`}
										className={styles.iconButton}
										onClick={(event) => {
											event.stopPropagation();
											const rect = event.currentTarget.getBoundingClientRect();
											onContextMenu(node, {
												...event,
												clientX: rect.right,
												clientY: rect.bottom,
												preventDefault: () => event.preventDefault(),
												stopPropagation: () => event.stopPropagation(),
											} as React.MouseEvent);
										}}
										type="button"
									>
										<EllipsisVertical className="size-4" />
									</button>
								</td>
							</tr>
						);
					})}
				</tbody>
			</table>
		</div>
	);
}
