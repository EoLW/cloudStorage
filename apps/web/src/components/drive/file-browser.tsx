"use client";

import {
	Alert,
	Breadcrumbs,
	Button,
	ListBox,
	SearchField,
	Select,
	Skeleton,
	Tooltip,
} from "@heroui/react";
import {
	keepPreviousData,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import {
	ArrowDown01,
	ArrowDownAZ,
	ArrowDownWideNarrow,
	ArrowUp01,
	ArrowUpAZ,
	ArrowUpNarrowWide,
	Copy,
	Download,
	Eye,
	FileArchive,
	FolderArchive,
	FolderInput,
	FolderPlus,
	Info,
	LayoutGrid,
	LayoutList,
	Link2,
	MessageSquareText,
	Pencil,
	RefreshCw,
	Search,
	Sparkles,
	Star,
	Trash2,
	Upload,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { useAiControls } from "@/components/ai/ai-chat-provider";
import { useUploads } from "@/components/upload/upload-provider";
import { resolveAiIndexBadgePresentation } from "@/lib/ai-index-badge-presentation";
import { showIndexReceipt } from "@/lib/ai-index-feedback";
import { api, dataUrl, errorMessage } from "@/lib/api";
import type { FileNode } from "@/lib/api-types";
import { isAiIndexableFile, isPreviewable } from "@/lib/file-kinds";
import {
	collectDroppedItems,
	containsDirectoryItems,
	selectionFromFileList,
} from "@/lib/fs-access";
import { href } from "@/lib/href";

import { ArchiveTasks } from "./archive-tasks";
import { ConfirmDialog } from "./confirm-dialog";
import { ContextMenu, type ContextMenuAction } from "./context-menu";
import { DetailsDrawer } from "./details-drawer";
import { DriveEmpty } from "./drive-empty";
import styles from "./file-browser.module.css";
import { FileList, type FileListView } from "./file-list";
import { FolderPickerDialog } from "./folder-picker-dialog";
import { SelectionCheckbox } from "./selection-checkbox";
import { TextInputDialog } from "./text-input-dialog";

const PreviewDialog = dynamic(
	() =>
		import("@/components/preview/preview-dialog").then(
			(module) => module.PreviewDialog,
		),
	{ ssr: false },
);

const ShareDialog = dynamic(
	() =>
		import("@/components/shares/share-dialog").then(
			(module) => module.ShareDialog,
		),
	{ ssr: false },
);

type BrowserMode = "files" | "recent" | "favorites" | "search";
type SortKey = "name" | "size" | "createdAt" | "updatedAt";
type TypeFilter = "all" | "file" | "folder";

const PAGE_SIZE = 50;

const SORT_OPTIONS: { id: SortKey; label: string }[] = [
	{ id: "name", label: "按名称" },
	{ id: "size", label: "按大小" },
	{ id: "createdAt", label: "按创建时间" },
	{ id: "updatedAt", label: "按修改时间" },
];

const TYPE_OPTIONS: { id: TypeFilter; label: string }[] = [
	{ id: "all", label: "全部类型" },
	{ id: "file", label: "仅文件" },
	{ id: "folder", label: "仅文件夹" },
];

function sortItems(
	items: FileNode[],
	sort: SortKey,
	direction: "asc" | "desc",
	type: TypeFilter,
) {
	const filtered =
		type === "all" ? items : items.filter((item) => item.type === type);
	const factor = direction === "asc" ? 1 : -1;
	return [...filtered].sort((a, b) => {
		if (a.type !== b.type) {
			return a.type === "folder" ? -1 : 1;
		}
		switch (sort) {
			case "size":
				return (a.size - b.size) * factor;
			case "createdAt":
				return (
					(new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) *
					factor
				);
			case "updatedAt":
				return (
					(new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime()) *
					factor
				);
			default:
				return a.name.localeCompare(b.name, "zh-CN") * factor;
		}
	});
}

function MenuSelect({
	ariaLabel,
	value,
	options,
	onChange,
	className,
}: {
	ariaLabel: string;
	value: string;
	options: { id: string; label: string }[];
	onChange: (value: string) => void;
	className?: string;
}) {
	return (
		<Select
			aria-label={ariaLabel}
			className={className ?? "w-36"}
			selectedKey={value}
			onSelectionChange={(key) => {
				if (key) {
					onChange(String(key));
				}
			}}
		>
			<Select.Trigger>
				<Select.Value />
				<Select.Indicator />
			</Select.Trigger>
			<Select.Popover>
				<ListBox>
					{options.map((option) => (
						<ListBox.Item
							id={option.id}
							key={option.id}
							textValue={option.label}
						>
							{option.label}
							<ListBox.ItemIndicator />
						</ListBox.Item>
					))}
				</ListBox>
			</Select.Popover>
		</Select>
	);
}

function isInteractiveContextTarget(target: EventTarget | null) {
	if (!(target instanceof Element)) {
		return false;
	}
	return Boolean(
		target.closest(
			"input, textarea, button, a, select, [role='button'], [role='combobox'], [role='textbox'], [role='menuitem'], [contenteditable='true']",
		),
	);
}

function SortDirectionIcon({
	sort,
	direction,
}: {
	sort: SortKey;
	direction: "asc" | "desc";
}) {
	const ascending = direction === "asc";
	switch (sort) {
		case "name":
			return ascending ? (
				<ArrowDownAZ className="size-4" />
			) : (
				<ArrowUpAZ className="size-4" />
			);
		case "size":
			return ascending ? (
				<ArrowDown01 className="size-4" />
			) : (
				<ArrowUp01 className="size-4" />
			);
		case "createdAt":
		case "updatedAt":
			return ascending ? (
				<ArrowDownWideNarrow className="size-4" />
			) : (
				<ArrowUpNarrowWide className="size-4" />
			);
		default: {
			const _exhaustive: never = sort;
			return _exhaustive;
		}
	}
}

export function FileBrowser({
	mode,
	folderId = null,
	searchQuery = "",
	title,
}: {
	mode: BrowserMode;
	folderId?: string | null;
	searchQuery?: string;
	title: string;
}) {
	const router = useRouter();
	const queryClient = useQueryClient();
	const { openDialog, setDefaultTarget, enqueueSelection } = useUploads();
	const { detailsNodeId, openDetailsDrawer, closeDetailsDrawer, askInScope } =
		useAiControls();

	const [view, setView] = useState<FileListView>("list");
	const [sort, setSort] = useState<SortKey>(
		mode === "recent" ? "updatedAt" : "name",
	);
	const [direction, setDirection] = useState<"asc" | "desc">(
		mode === "recent" ? "desc" : "asc",
	);
	const [preserveOrder, setPreserveOrder] = useState(
		mode === "recent" || mode === "favorites",
	);
	const [type, setType] = useState<TypeFilter>("all");
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([
		undefined,
	]);
	const [pageIndex, setPageIndex] = useState(0);
	const [searchTerm, setSearchTerm] = useState(() => searchQuery);

	const [menu, setMenu] = useState<
		| { x: number; y: number; node: FileNode }
		| { x: number; y: number; blank: true }
		| null
	>(null);
	const [previewNode, setPreviewNode] = useState<FileNode | null>(null);
	const [shareNode, setShareNode] = useState<FileNode | null>(null);
	const [renameNode, setRenameNode] = useState<FileNode | null>(null);
	const [deleteIds, setDeleteIds] = useState<string[] | null>(null);
	const [newFolderOpen, setNewFolderOpen] = useState(false);
	const [picker, setPicker] = useState<{
		mode: "move" | "copy";
		ids: string[];
	} | null>(null);
	const [aiIndexingNodeIds, setAiIndexingNodeIds] = useState<Set<string>>(
		new Set(),
	);

	const cursor = cursorStack[pageIndex];

	const statusQuery = useQuery({
		queryKey: ["storage", "status"],
		queryFn: () => api.storage.status(),
		staleTime: 15_000,
		refetchInterval: 15_000,
		retry: false,
	});
	const readOnly = statusQuery.data?.readOnly ?? false;

	const filesQuery = useQuery({
		queryKey: ["files", folderId, sort, direction, type, cursor],
		queryFn: () =>
			api.files.list({
				parentId: folderId,
				sort,
				direction,
				type,
				cursor,
				limit: PAGE_SIZE,
			}),
		enabled: mode === "files",
		placeholderData: keepPreviousData,
	});

	const recentQuery = useQuery({
		queryKey: ["recent"],
		queryFn: () => api.recent.list({ limit: 100 }),
		enabled: mode === "recent",
	});

	const favoritesQuery = useQuery({
		queryKey: ["favorites"],
		queryFn: () => api.favorites.list(),
		enabled: mode === "favorites",
	});

	const searchQueryResult = useQuery({
		queryKey: ["search", searchQuery, sort, direction, type],
		queryFn: () =>
			api.search.query({
				q: searchQuery,
				type,
				sort,
				direction,
				limit: 200,
			}),
		enabled: mode === "search" && searchQuery.trim().length > 0,
	});

	const sourceQuery =
		mode === "files"
			? filesQuery
			: mode === "recent"
				? recentQuery
				: mode === "favorites"
					? favoritesQuery
					: searchQueryResult;

	const rawItems = sourceQuery.data?.items ?? [];
	const items = useMemo(() => {
		if (preserveOrder) {
			return type === "all"
				? rawItems
				: rawItems.filter((item) => item.type === type);
		}
		return sortItems(rawItems, sort, direction, type);
	}, [rawItems, sort, direction, type, preserveOrder]);

	const indexableNodeIds = useMemo(
		() => items.filter(isAiIndexableFile).map((item) => item.id),
		[items],
	);

	const aiIndexStatusQuery = useQuery({
		queryKey: ["ai", "index-status", "nodes", indexableNodeIds],
		queryFn: () => api.ai.getIndexStatus({ nodeIds: indexableNodeIds }),
		enabled: indexableNodeIds.length > 0,
		refetchInterval: (query) => {
			const nodeItems = query.state.data?.items;
			if (!nodeItems) return false;
			return Object.values(nodeItems).some(
				(item) => item.status === "pending" || item.status === "indexing",
			)
				? 4000
				: false;
		},
		retry: false,
	});
	const aiIndexEnabled = aiIndexStatusQuery.data?.summary.enabled ?? false;
	const aiIndexItems = aiIndexStatusQuery.data?.items;
	const total =
		mode === "files"
			? (filesQuery.data?.total ?? items.length)
			: mode === "search"
				? (searchQueryResult.data?.total ?? rawItems.length)
				: rawItems.length;

	const breadcrumb =
		mode === "files"
			? (filesQuery.data?.breadcrumb ?? [{ id: null, name: "全部文件" }])
			: [{ id: null, name: title }];
	const currentFolderName =
		mode === "files"
			? (breadcrumb[breadcrumb.length - 1]?.name ?? "全部文件")
			: title;

	const loading = sourceQuery.isPending && !sourceQuery.data;
	const error = sourceQuery.isError;

	// biome-ignore lint/correctness/useExhaustiveDependencies: 目录、浏览模式或搜索词变化时需要重置选择、游标与页码
	useEffect(() => {
		setSelected(new Set());
		setCursorStack([undefined]);
		setPageIndex(0);
		setSearchTerm(searchQuery);
	}, [folderId, mode, searchQuery]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 排序或类型变化时需要回到第一页
	useEffect(() => {
		setCursorStack([undefined]);
		setPageIndex(0);
	}, [sort, direction, type]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 翻页时需要清空已选项
	useEffect(() => {
		setSelected(new Set());
	}, [pageIndex]);

	useEffect(() => {
		if (mode === "files") {
			setDefaultTarget(folderId, currentFolderName);
		}
	}, [currentFolderName, folderId, mode, setDefaultTarget]);

	useEffect(() => {
		try {
			const stored = window.localStorage.getItem("cloudstorage:file-view:v1");
			if (stored === "grid" || stored === "list") {
				setView(stored);
			}
			const rawPrefs = window.localStorage.getItem(
				"cloudstorage:file-prefs:v1",
			);
			if (rawPrefs) {
				const prefs = JSON.parse(rawPrefs) as {
					sort?: SortKey;
					direction?: "asc" | "desc";
					type?: TypeFilter;
				};
				if (
					prefs.sort &&
					["name", "size", "createdAt", "updatedAt"].includes(prefs.sort)
				) {
					setSort(prefs.sort);
					setPreserveOrder(false);
				}
				if (prefs.direction === "asc" || prefs.direction === "desc") {
					setDirection(prefs.direction);
				}
				if (
					prefs.type === "all" ||
					prefs.type === "file" ||
					prefs.type === "folder"
				) {
					setType(prefs.type);
				}
			}
		} catch {
			// 忽略存储不可用。
		}
	}, []);

	useEffect(() => {
		try {
			window.localStorage.setItem(
				"cloudstorage:file-prefs:v1",
				JSON.stringify({ sort, direction, type }),
			);
		} catch {
			// 忽略存储不可用。
		}
	}, [direction, sort, type]);

	function changeView(next: FileListView) {
		setView(next);
		try {
			window.localStorage.setItem("cloudstorage:file-view:v1", next);
		} catch {
			// 忽略存储不可用。
		}
	}

	const allSelected =
		items.length > 0 && items.every((item) => selected.has(item.id));
	const someSelected = selected.size > 0 && !allSelected;

	function toggleSelect(id: string, value: boolean) {
		setSelected((previous) => {
			const next = new Set(previous);
			if (value) {
				next.add(id);
			} else {
				next.delete(id);
			}
			return next;
		});
	}

	function selectAll(value: boolean) {
		setSelected(value ? new Set(items.map((item) => item.id)) : new Set());
	}

	function goToFolder(node: FileNode) {
		if (mode === "files") {
			router.push(href(`/files?folder=${node.id}`));
		} else {
			router.push(href(`/files?folder=${node.id}`));
		}
	}

	function openNode(node: FileNode) {
		if (node.type === "folder") {
			goToFolder(node);
			return;
		}
		setPreviewNode(node);
		void api.files.touch({ id: node.id }).catch(() => undefined);
	}

	function invalidateAll() {
		void queryClient.invalidateQueries({ queryKey: ["files"] });
		void queryClient.invalidateQueries({ queryKey: ["ai", "sessions"] });
		void queryClient.invalidateQueries({ queryKey: ["ai", "session"] });
		void queryClient.invalidateQueries({ queryKey: ["recent"] });
		void queryClient.invalidateQueries({ queryKey: ["favorites"] });
		void queryClient.invalidateQueries({ queryKey: ["search"] });
		void queryClient.invalidateQueries({ queryKey: ["ai", "index-status"] });
	}

	async function triggerAiIndex(node: FileNode) {
		setAiIndexingNodeIds((previous) => {
			const next = new Set(previous);
			next.add(node.id);
			return next;
		});
		try {
			const result = await api.ai.indexNode({ nodeId: node.id });
			showIndexReceipt(result);
			await queryClient.invalidateQueries({ queryKey: ["ai", "index-status"] });
		} catch (indexError) {
			toast.error(errorMessage(indexError));
		} finally {
			setAiIndexingNodeIds((previous) => {
				const next = new Set(previous);
				next.delete(node.id);
				return next;
			});
		}
	}

	async function downloadNodes(ids: string[]) {
		if (ids.length === 0) {
			return;
		}
		try {
			const result = await api.files.downloadUrl({ ids });
			const anchor = document.createElement("a");
			anchor.href = result.url.startsWith("http")
				? result.url
				: dataUrl(result.url);
			anchor.rel = "noopener";
			anchor.click();
		} catch (downloadError) {
			toast.error(errorMessage(downloadError));
		}
	}

	async function moveNodes(ids: string[], targetId: string | null) {
		if (readOnly) {
			toast.error("同步未完成，文件空间暂时只读");
			return;
		}
		const filtered = ids.filter((id) => id !== targetId);
		if (filtered.length === 0) {
			return;
		}
		try {
			const result = await api.files.move({ ids: filtered, targetId });
			toast.success(`已移动 ${result.moved} 项`);
			setSelected(new Set());
			invalidateAll();
		} catch (moveError) {
			toast.error(errorMessage(moveError));
		}
	}

	async function copyNodes(ids: string[], targetId: string | null) {
		if (readOnly) {
			toast.error("同步未完成，文件空间暂时只读");
			return;
		}
		try {
			const result = await api.files.copy({ ids, targetId });
			toast.success(`已复制 ${result.copied} 项`);
			setSelected(new Set());
			invalidateAll();
		} catch (copyError) {
			toast.error(errorMessage(copyError));
		}
	}

	async function toggleFavorite(node: FileNode) {
		try {
			const result = await api.favorites.toggle({ nodeId: node.id });
			toast.success(result.isFavorite ? "已加入收藏" : "已取消收藏");
			invalidateAll();
		} catch (favoriteError) {
			toast.error(errorMessage(favoriteError));
		}
	}

	async function archiveNodes(ids: string[]) {
		if (readOnly) {
			toast.error("同步未完成，文件空间暂时只读");
			return;
		}
		try {
			await api.archives.create({ nodeIds: ids });
			toast.success("已开始后台压缩，可在列表上方查看进度");
			void queryClient.invalidateQueries({ queryKey: ["archives"] });
		} catch (archiveError) {
			toast.error(errorMessage(archiveError));
		}
	}

	async function extractArchive(node: FileNode) {
		if (readOnly) {
			toast.error("同步未完成，文件空间暂时只读");
			return;
		}
		try {
			await api.archives.extract({ nodeId: node.id });
			toast.success("已开始后台解压，将在当前目录创建新文件夹");
			void queryClient.invalidateQueries({ queryKey: ["archives"] });
		} catch (archiveError) {
			toast.error(errorMessage(archiveError));
		}
	}

	async function handleUploadFiles(
		targetId: string | null,
		event: React.DragEvent,
	) {
		if (readOnly) {
			toast.error("同步未完成，文件空间暂时只读");
			return;
		}
		const transfer = event.dataTransfer;
		// DataTransfer 在事件结束前才有效，先同步判断是否包含目录。
		const droppedFolder = containsDirectoryItems(transfer.items);
		try {
			const selection = await collectDroppedItems(transfer.items);
			if (selection.files.length > 0) {
				void enqueueSelection(selection, { parentId: targetId });
			} else if (droppedFolder) {
				toast.info("当前环境无法读取文件夹内容，请改用「上传」中的选择文件夹");
			} else if (transfer.files.length > 0) {
				void enqueueSelection(selectionFromFileList(transfer.files), {
					parentId: targetId,
				});
			}
		} catch (uploadError) {
			toast.error(errorMessage(uploadError));
		}
	}

	function idsFor(node: FileNode) {
		return selected.has(node.id) && selected.size > 1
			? [...selected]
			: [node.id];
	}

	function buildNodeActions(): ContextMenuAction[] {
		if (!menu || !("node" in menu)) {
			return [];
		}
		const node = menu.node;
		const ids = idsFor(node);
		const multi = ids.length > 1;
		return [
			{
				id: "open",
				label: node.type === "folder" ? "打开" : "预览",
				icon: Eye,
				disabled: node.type === "file" && !isPreviewable(node),
				onSelect: () => openNode(node),
			},
			{
				id: "download",
				label: multi
					? `下载 ${ids.length} 项`
					: node.type === "folder"
						? "下载文件夹 (ZIP)"
						: "下载",
				icon: Download,
				onSelect: () => void downloadNodes(ids),
			},
			{
				id: "rename",
				label: "重命名",
				icon: Pencil,
				disabled: multi || readOnly,
				onSelect: () => setRenameNode(node),
			},
			{
				id: "share",
				label: "分享",
				icon: Link2,
				onSelect: () => setShareNode(node),
			},
			{
				id: "copy",
				label: "复制",
				icon: Copy,
				disabled: readOnly,
				onSelect: () => setPicker({ mode: "copy", ids }),
			},
			{
				id: "move",
				label: "移动到",
				icon: FolderInput,
				disabled: readOnly,
				onSelect: () => setPicker({ mode: "move", ids }),
			},
			{
				id: "favorite",
				label: node.isFavorite ? "取消收藏" : "收藏",
				icon: Star,
				onSelect: () => void toggleFavorite(node),
			},
			{
				id: "details",
				label: "详情",
				icon: Info,
				onSelect: () => openDetailsDrawer(node.id),
			},
			...(!multi && mode === "files"
				? [
						{
							id: "ai-ask-scope",
							label: "在此范围提问",
							icon: MessageSquareText,
							onSelect: () =>
								askInScope({
									scopeType: node.type === "folder" ? "folder" : "file",
									scopeNodeId: node.id,
									scopeNodeName: node.name,
								}),
						} satisfies ContextMenuAction,
					]
				: []),
			...(!multi && aiIndexEnabled && isAiIndexableFile(node)
				? (() => {
						const indexItem = aiIndexItems?.[node.id];
						const presentation = resolveAiIndexBadgePresentation({
							item: indexItem,
							aiEnabled: aiIndexEnabled,
							hasTrigger: true,
						});
						const inProgress =
							indexItem?.status === "pending" ||
							indexItem?.status === "indexing" ||
							aiIndexingNodeIds.has(node.id);
						if (!presentation.canTrigger && !inProgress) return [];
						const label = inProgress ? "文档索引中" : presentation.actionLabel;
						return [
							{
								id: "ai-index",
								label,
								icon: Sparkles,
								disabled: inProgress,
								onSelect: () => void triggerAiIndex(node),
							} satisfies ContextMenuAction,
						];
					})()
				: []),
			{
				id: "archive",
				label: "压缩为 ZIP",
				icon: FileArchive,
				separatorBefore: true,
				disabled: readOnly,
				onSelect: () => void archiveNodes(ids),
			},
			...(node.type === "file" && node.name.toLowerCase().endsWith(".zip")
				? [
						{
							id: "extract",
							label: "解压到新文件夹",
							icon: FolderArchive,
							disabled: readOnly,
							onSelect: () => void extractArchive(node),
						} satisfies ContextMenuAction,
					]
				: []),
			{
				id: "delete",
				label: multi ? `删除 ${ids.length} 项` : "删除",
				icon: Trash2,
				danger: true,
				disabled: readOnly,
				onSelect: () => setDeleteIds(ids),
			},
		];
	}

	const nodeActions = buildNodeActions();

	const blankActions: ContextMenuAction[] = useMemo(
		() => [
			{
				id: "new-folder",
				label: "新建文件夹",
				icon: FolderPlus,
				disabled: mode !== "files" || readOnly,
				onSelect: () => setNewFolderOpen(true),
			},
			{
				id: "upload",
				label: "上传文件到此处",
				icon: FileArchive,
				separatorBefore: true,
				disabled: mode !== "files" || readOnly,
				onSelect: () => openDialog(folderId, currentFolderName),
			},
		],
		[currentFolderName, folderId, mode, openDialog, readOnly],
	);

	const deleteDialogDescription =
		deleteIds && deleteIds.length > 1
			? `选中的 ${deleteIds.length} 项将移入回收站，30 天内可以恢复。`
			: "该项目将移入回收站，30 天内可以恢复。";

	return (
		<section className={styles.browser}>
			<header className={styles.pageHeader}>
				<div className={styles.titleBlock}>
					<h1>{mode === "files" ? currentFolderName : title}</h1>
					<p>{loading ? "正在加载…" : `${total} 个项目`}</p>
				</div>
				<div className={styles.headerActions}>
					{mode === "files" ? (
						<>
							<Button
								isDisabled={readOnly}
								onPress={() => setNewFolderOpen(true)}
								size="sm"
								variant="secondary"
							>
								<FolderPlus className="size-4" />
								新建文件夹
							</Button>
							<Button
								isDisabled={readOnly}
								onPress={() => openDialog(folderId, currentFolderName)}
								size="sm"
							>
								<Upload className="size-4" />
								上传
							</Button>
						</>
					) : null}
					<Tooltip>
						<Tooltip.Trigger>
							<Button
								isIconOnly
								aria-label="刷新列表"
								onPress={() => {
									void sourceQuery.refetch();
									if (indexableNodeIds.length > 0) {
										void aiIndexStatusQuery.refetch();
									}
								}}
								size="sm"
								variant="ghost"
							>
								<RefreshCw className="size-4" />
							</Button>
						</Tooltip.Trigger>
						<Tooltip.Content>刷新</Tooltip.Content>
					</Tooltip>
				</div>
			</header>

			<div className={styles.toolbar}>
				<div className={styles.toolbarLeft}>
					<SelectionCheckbox
						ariaLabel="全选当前列表"
						checked={allSelected}
						disabled={items.length === 0}
						indeterminate={someSelected}
						onChange={selectAll}
					/>
					{selected.size > 0 ? (
						<div className={styles.batchBar}>
							<span>已选 {selected.size} 项</span>
							<Tooltip>
								<Tooltip.Trigger>
									<Button
										isIconOnly
										aria-label="批量删除"
										isDisabled={readOnly}
										onPress={() => setDeleteIds([...selected])}
										size="sm"
										variant="danger-soft"
									>
										<Trash2 className="size-4" />
									</Button>
								</Tooltip.Trigger>
								<Tooltip.Content>移入回收站</Tooltip.Content>
							</Tooltip>
							<Tooltip>
								<Tooltip.Trigger>
									<Button
										isIconOnly
										aria-label="批量移动到"
										isDisabled={readOnly}
										onPress={() =>
											setPicker({ mode: "move", ids: [...selected] })
										}
										size="sm"
										variant="ghost"
									>
										<FolderInput className="size-4" />
									</Button>
								</Tooltip.Trigger>
								<Tooltip.Content>移动到</Tooltip.Content>
							</Tooltip>
							<Tooltip>
								<Tooltip.Trigger>
									<Button
										isIconOnly
										aria-label="批量压缩"
										isDisabled={readOnly}
										onPress={() => void archiveNodes([...selected])}
										size="sm"
										variant="ghost"
									>
										<FileArchive className="size-4" />
									</Button>
								</Tooltip.Trigger>
								<Tooltip.Content>压缩为 ZIP</Tooltip.Content>
							</Tooltip>
						</div>
					) : null}
				</div>

				<div className={styles.toolbarRight}>
					<SearchField
						aria-label="搜索文件"
						className={styles.inlineSearch}
						name="drive-search"
						onSubmit={(value) => {
							const trimmed = value.trim();
							if (trimmed) {
								router.push(href(`/search?q=${encodeURIComponent(trimmed)}`));
							}
						}}
						value={searchTerm}
						onChange={setSearchTerm}
					>
						<SearchField.Group>
							<SearchField.SearchIcon />
							<SearchField.Input placeholder="搜索文件与文件夹" />
							<SearchField.ClearButton />
						</SearchField.Group>
					</SearchField>
					<MenuSelect
						ariaLabel="排序方式"
						onChange={(value) => {
							setPreserveOrder(false);
							setSort(value as SortKey);
						}}
						options={SORT_OPTIONS}
						value={sort}
					/>
					<Button
						isIconOnly
						aria-label={direction === "asc" ? "改为降序" : "改为升序"}
						onPress={() => {
							setPreserveOrder(false);
							setDirection((current) => (current === "asc" ? "desc" : "asc"));
						}}
						size="sm"
						variant="ghost"
					>
						<SortDirectionIcon direction={direction} sort={sort} />
					</Button>
					<MenuSelect
						ariaLabel="类型筛选"
						className="w-28"
						onChange={(value) => setType(value as TypeFilter)}
						options={TYPE_OPTIONS}
						value={type}
					/>
					<div className={styles.viewToggle}>
						<button
							aria-label="列表视图"
							aria-pressed={view === "list"}
							className={`${styles.viewButton} ${view === "list" ? styles.viewButtonActive : ""}`}
							onClick={() => changeView("list")}
							type="button"
						>
							<LayoutList className="size-4" />
						</button>
						<button
							aria-label="网格视图"
							aria-pressed={view === "grid"}
							className={`${styles.viewButton} ${view === "grid" ? styles.viewButtonActive : ""}`}
							onClick={() => changeView("grid")}
							type="button"
						>
							<LayoutGrid className="size-4" />
						</button>
					</div>
				</div>
			</div>

			{mode === "files" && breadcrumb.length > 0 ? (
				<Breadcrumbs className={styles.breadcrumb}>
					{breadcrumb.map((crumb, index) => (
						<Breadcrumbs.Item
							key={crumb.id ?? "root"}
							onPress={() => {
								if (index === breadcrumb.length - 1) {
									return;
								}
								router.push(
									crumb.id ? href(`/files?folder=${crumb.id}`) : href("/files"),
								);
							}}
						>
							{index === 0 ? "全部文件" : crumb.name}
						</Breadcrumbs.Item>
					))}
				</Breadcrumbs>
			) : null}

			<ArchiveTasks />

			{error ? (
				<Alert status="danger">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>无法加载列表</Alert.Title>
						<Alert.Description>
							{errorMessage(
								(sourceQuery.error as Error) ?? new Error("请求失败"),
							)}
						</Alert.Description>
					</Alert.Content>
					<Button
						onPress={() => void sourceQuery.refetch()}
						size="sm"
						variant="secondary"
					>
						重试
					</Button>
				</Alert>
			) : mode === "search" && !searchQuery.trim() ? (
				<DriveEmpty
					description="输入关键词后按回车，搜索文件与文件夹的展示名和相对路径。"
					icon={<Search className="size-7" strokeWidth={1.6} />}
					title="搜索文件空间"
				/>
			) : loading ? (
				<div className={styles.loadingGrid}>
					<Skeleton className="h-9 rounded-lg" />
					<Skeleton className="h-9 rounded-lg" />
					<Skeleton className="h-9 rounded-lg" />
					<Skeleton className="h-9 rounded-lg" />
				</div>
			) : (
				<>
					<section
						aria-label="文件列表"
						className={styles.listSurface}
						data-file-interactive="true"
						onContextMenu={(event) => {
							if (isInteractiveContextTarget(event.target)) {
								return;
							}
							event.preventDefault();
							setMenu({ x: event.clientX, y: event.clientY, blank: true });
						}}
						onDragOver={(event) => {
							if (!readOnly && event.dataTransfer.types.includes("Files")) {
								event.preventDefault();
							}
						}}
						onDrop={(event) => {
							if (event.dataTransfer.files.length > 0) {
								event.preventDefault();
								void handleUploadFiles(folderId, event);
							}
						}}
					>
						<FileList
							aiIndexEnabled={aiIndexEnabled}
							aiIndexItems={aiIndexItems}
							aiIndexingNodeIds={aiIndexingNodeIds}
							dragIdsFor={idsFor}
							emptyState={
								<DriveEmpty
									action={
										mode === "files" ? (
											<div className={styles.emptyActions}>
												<Button
													isDisabled={readOnly}
													onPress={() =>
														openDialog(folderId, currentFolderName)
													}
													size="sm"
												>
													上传文件
												</Button>
												<Button
													isDisabled={readOnly}
													onPress={() => setNewFolderOpen(true)}
													size="sm"
													variant="secondary"
												>
													新建文件夹
												</Button>
											</div>
										) : null
									}
									description={
										mode === "recent"
											? "查看过的文件会出现在这里。"
											: mode === "favorites"
												? "在文件操作菜单中收藏后，会出现在这里。"
												: mode === "search"
													? "换一个关键词或调整筛选条件。"
													: "把文件拖到这里，或使用上传按钮开始。"
									}
									title={
										mode === "recent"
											? "暂无最近使用"
											: mode === "favorites"
												? "还没有收藏"
												: mode === "search"
													? "没有匹配结果"
													: "这个文件夹是空的"
									}
								/>
							}
							items={items}
							loading={loading}
							onContextMenu={(node, event) => {
								event.preventDefault();
								event.stopPropagation();
								if (!selected.has(node.id)) {
									setSelected(new Set([node.id]));
								}
								setMenu({ x: event.clientX, y: event.clientY, node });
							}}
							onMoveDrop={(folder, ids) => void moveNodes(ids, folder.id)}
							onOpen={openNode}
							onToggleSelect={toggleSelect}
							onTriggerAiIndex={(node) => void triggerAiIndex(node)}
							onUploadDrop={(folder, event) =>
								void handleUploadFiles(folder.id, event)
							}
							readOnly={readOnly}
							selected={selected}
							view={view}
						/>
					</section>

					{mode === "files" && total > PAGE_SIZE ? (
						<div className={styles.pagination}>
							<span>
								第 {pageIndex + 1} 页 · 共 {total} 项
							</span>
							<div className={styles.paginationActions}>
								<Button
									isDisabled={pageIndex === 0}
									onPress={() => {
										setCursorStack((previous) => previous.slice(0, -1));
										setPageIndex((current) => Math.max(0, current - 1));
									}}
									size="sm"
									variant="secondary"
								>
									上一页
								</Button>
								<Button
									isDisabled={!filesQuery.data?.nextCursor}
									onPress={() => {
										const nextCursor = filesQuery.data?.nextCursor;
										if (!nextCursor) {
											return;
										}
										setCursorStack((previous) => [...previous, nextCursor]);
										setPageIndex((current) => current + 1);
									}}
									size="sm"
									variant="secondary"
								>
									下一页
								</Button>
							</div>
						</div>
					) : null}
				</>
			)}

			{menu ? (
				<ContextMenu
					actions={"blank" in menu ? blankActions : nodeActions}
					onClose={() => setMenu(null)}
					x={menu.x}
					y={menu.y}
				/>
			) : null}

			<PreviewDialog
				node={previewNode}
				onOpenChange={(open) => {
					if (!open) {
						setPreviewNode(null);
					}
				}}
				open={Boolean(previewNode)}
			/>
			<ShareDialog
				node={shareNode}
				onOpenChange={(open) => {
					if (!open) {
						setShareNode(null);
					}
				}}
				open={Boolean(shareNode)}
			/>
			<DetailsDrawer
				nodeId={detailsNodeId}
				onOpenChange={(open) => {
					if (!open) {
						closeDetailsDrawer();
					}
				}}
				open={Boolean(detailsNodeId)}
			/>
			<TextInputDialog
				description="重命名只改变展示名，不会移动物理对象。"
				initialValue={renameNode?.name ?? ""}
				label="新名称"
				onOpenChange={(open) => {
					if (!open) {
						setRenameNode(null);
					}
				}}
				onSubmit={async (value) => {
					if (!renameNode) {
						return;
					}
					await api.files.rename({ id: renameNode.id, name: value });
					toast.success("已重命名");
					invalidateAll();
				}}
				open={Boolean(renameNode)}
				title="重命名"
			/>
			<TextInputDialog
				description={`将在「${currentFolderName}」中创建。`}
				label="文件夹名称"
				onOpenChange={setNewFolderOpen}
				onSubmit={async (value) => {
					await api.files.createFolder({ parentId: folderId, name: value });
					toast.success("文件夹已创建");
					invalidateAll();
				}}
				open={newFolderOpen}
				title="新建文件夹"
			/>
			<FolderPickerDialog
				description={
					picker?.mode === "copy"
						? "复制会在目标位置创建新副本。"
						: "移动不会改变文件内容与物理对象。"
				}
				excludeIds={picker?.ids ?? []}
				onConfirm={async (targetId) => {
					if (!picker) {
						return;
					}
					if (picker.mode === "move") {
						await moveNodes(picker.ids, targetId);
					} else {
						await copyNodes(picker.ids, targetId);
					}
					setPicker(null);
				}}
				onOpenChange={(open) => {
					if (!open) {
						setPicker(null);
					}
				}}
				open={Boolean(picker)}
				title={picker?.mode === "copy" ? "复制到" : "移动到"}
				confirmLabel={picker?.mode === "copy" ? "复制到这里" : "移到这里"}
			/>
			<ConfirmDialog
				danger
				description={deleteDialogDescription}
				onConfirm={async () => {
					if (!deleteIds) {
						return;
					}
					const result = await api.files.delete({ ids: deleteIds });
					toast.success(`已将 ${result.deleted} 项移入回收站`);
					setSelected(new Set());
					setDeleteIds(null);
					invalidateAll();
				}}
				onOpenChange={(open) => {
					if (!open) {
						setDeleteIds(null);
					}
				}}
				open={Boolean(deleteIds)}
				title="移入回收站"
				confirmLabel="移入回收站"
			/>
		</section>
	);
}
