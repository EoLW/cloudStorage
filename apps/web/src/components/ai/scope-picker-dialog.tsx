"use client";

import { Alert, Breadcrumbs, Button, Modal, Skeleton } from "@heroui/react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Check, ChevronRight, FileText, Folder, Globe } from "lucide-react";
import { useEffect, useState } from "react";
import {
	type AiChatScopeSelection,
	WORKSPACE_SCOPE,
} from "@/lib/ai-drawer-state";
import { api, errorMessage } from "@/lib/api";
import type { Crumb, FileNode } from "@/lib/api-types";

import styles from "./ai-chat-drawer.module.css";

export function ScopePickerDialog({
	open,
	onOpenChange,
	currentScope,
	onSelect,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	currentScope: AiChatScopeSelection;
	onSelect: (scope: AiChatScopeSelection) => void;
}) {
	const [folderId, setFolderId] = useState<string | null>(null);
	const [selectedFile, setSelectedFile] = useState<FileNode | null>(null);

	useEffect(() => {
		if (open) {
			setFolderId(
				currentScope.scopeType === "folder" ? currentScope.scopeNodeId : null,
			);
			setSelectedFile(null);
		}
	}, [open, currentScope]);

	const listQuery = useInfiniteQuery({
		queryKey: ["files", "ai-scope-picker", folderId],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			api.files.list({
				parentId: folderId,
				cursor: pageParam,
				type: "all",
				sort: "name",
				direction: "asc",
				limit: 200,
			}),
		enabled: open,
		getNextPageParam: (last) => last.nextCursor,
	});

	const items = listQuery.data?.pages.flatMap((page) => page.items) ?? [];
	const breadcrumb: Crumb[] = listQuery.data?.pages[0]?.breadcrumb ?? [
		{ id: null, name: "全部文件" },
	];
	const currentFolder = breadcrumb[breadcrumb.length - 1];

	function handleConfirm() {
		if (selectedFile) {
			onSelect({
				scopeType: "file",
				scopeNodeId: selectedFile.id,
				scopeNodeName: selectedFile.name,
			});
		} else if (folderId) {
			onSelect({
				scopeType: "folder",
				scopeNodeId: folderId,
				scopeNodeName: currentFolder?.name ?? "当前文件夹",
			});
		} else {
			onSelect(WORKSPACE_SCOPE);
		}
		onOpenChange(false);
	}

	const confirmLabel = selectedFile
		? `限定文件「${selectedFile.name}」`
		: folderId
			? `限定文件夹「${currentFolder?.name ?? "当前文件夹"}」`
			: "限定全文件空间";

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[520px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>选择检索作用域</Modal.Heading>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-3">
						{listQuery.isError ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>无法加载目录</Alert.Title>
									<Alert.Description>
										{errorMessage(listQuery.error)}
									</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}

						<div className={styles.scopePickerTop}>
							<Breadcrumbs>
								{breadcrumb.map((crumb, index) => (
									<Breadcrumbs.Item
										key={crumb.id ?? "root"}
										onPress={() => {
											setFolderId(crumb.id);
											setSelectedFile(null);
										}}
									>
										{index === 0 ? "全部文件" : crumb.name}
									</Breadcrumbs.Item>
								))}
							</Breadcrumbs>
							<Button
								onPress={() => {
									onSelect(WORKSPACE_SCOPE);
									onOpenChange(false);
								}}
								size="sm"
								variant="ghost"
							>
								<Globe className="size-3.5" />
								全文件空间
							</Button>
						</div>

						<div className={styles.scopePickerList}>
							{listQuery.isLoading ? (
								<div className="flex flex-col gap-2" aria-busy="true">
									<Skeleton className="h-9 rounded-lg" />
									<Skeleton className="h-9 rounded-lg" />
									<Skeleton className="h-9 rounded-lg" />
								</div>
							) : items.length > 0 ? (
								items.map((node) => {
									const isFolder = node.type === "folder";
									const isSelected = selectedFile?.id === node.id;
									return (
										<button
											className={`${styles.scopePickerRow} ${
												isSelected ? styles.scopePickerRowActive : ""
											}`}
											key={node.id}
											onClick={() => {
												if (isFolder) {
													setFolderId(node.id);
													setSelectedFile(null);
												} else {
													setSelectedFile(isSelected ? null : node);
												}
											}}
											type="button"
										>
											{isFolder ? (
												<Folder className="size-4 shrink-0 text-amber-500" />
											) : (
												<FileText className="text-muted size-4 shrink-0" />
											)}
											<span
												className={styles.scopePickerName}
												title={node.name}
											>
												{node.name}
											</span>
											{isFolder ? (
												<ChevronRight className="text-muted ms-auto size-4 shrink-0" />
											) : isSelected ? (
												<Check className="text-accent ms-auto size-4 shrink-0" />
											) : null}
										</button>
									);
								})
							) : (
								<p className={styles.scopePickerEmpty}>
									此目录为空，可直接限定当前文件夹。
								</p>
							)}
							{listQuery.hasNextPage ? (
								<Button
									isPending={listQuery.isFetchingNextPage}
									onPress={() => void listQuery.fetchNextPage()}
								>
									加载更多
								</Button>
							) : null}
						</div>
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button
							isDisabled={listQuery.isLoading || listQuery.isError}
							onPress={handleConfirm}
						>
							{confirmLabel}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
