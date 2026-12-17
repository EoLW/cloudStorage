"use client";

import { Alert, Breadcrumbs, Button, Modal, Skeleton } from "@heroui/react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Folder, FolderOpen } from "lucide-react";
import { useEffect, useState } from "react";

import { api, errorMessage } from "@/lib/api";
import type { Crumb } from "@/lib/api-types";

import styles from "./folder-picker.module.css";

export function FolderPickerDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel = "移到这里",
	excludeIds = [],
	onConfirm,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description?: string;
	confirmLabel?: string;
	/** null 表示根目录。 */
	excludeIds?: (string | null)[];
	onConfirm: (targetId: string | null, targetName: string) => Promise<void>;
}) {
	const [folderId, setFolderId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (open) {
			setFolderId(null);
			setError(null);
		}
	}, [open]);

	const foldersQuery = useQuery({
		queryKey: ["files", "picker", folderId],
		queryFn: () =>
			api.files.list({
				parentId: folderId,
				type: "folder",
				sort: "name",
				direction: "asc",
				limit: 200,
			}),
		enabled: open,
	});

	const breadcrumb: Crumb[] = foldersQuery.data?.breadcrumb ?? [
		{ id: null, name: "全部文件" },
	];
	const current = breadcrumb[breadcrumb.length - 1];

	async function handleConfirm() {
		setSubmitting(true);
		setError(null);
		try {
			await onConfirm(folderId, current?.name ?? "根目录");
			onOpenChange(false);
		} catch (confirmError) {
			setError(errorMessage(confirmError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[520px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>{title}</Modal.Heading>
						{description ? (
							<p className="text-muted text-sm">{description}</p>
						) : null}
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-3">
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>操作失败</Alert.Title>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
						<Breadcrumbs>
							{breadcrumb.map((crumb, index) => (
								<Breadcrumbs.Item
									key={crumb.id ?? "root"}
									onPress={() => setFolderId(crumb.id)}
								>
									{index === 0 ? "全部文件" : crumb.name}
								</Breadcrumbs.Item>
							))}
						</Breadcrumbs>
						<div className={styles.list}>
							{foldersQuery.isLoading ? (
								<div className="flex flex-col gap-2" aria-busy="true">
									<Skeleton className="h-9 rounded-lg" />
									<Skeleton className="h-9 rounded-lg" />
									<Skeleton className="h-9 rounded-lg" />
								</div>
							) : foldersQuery.isError ? (
								<p className={styles.empty} role="alert">
									无法加载文件夹，请重新打开选择器。
								</p>
							) : foldersQuery.data && foldersQuery.data.items.length > 0 ? (
								foldersQuery.data.items.map((folder) => {
									const excluded = excludeIds.includes(folder.id);
									return (
										<button
											className={styles.row}
											disabled={excluded}
											key={folder.id}
											onClick={() => setFolderId(folder.id)}
											type="button"
										>
											<Folder className="size-4 text-amber-500" />
											<span>{folder.name}</span>
											{excluded ? (
												<small>不可选</small>
											) : (
												<ChevronRight className="text-muted ms-auto size-4" />
											)}
										</button>
									);
								})
							) : (
								<p className={styles.empty}>
									此文件夹为空，可直接选择当前位置。
								</p>
							)}
						</div>
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button
							isDisabled={
								!foldersQuery.isSuccess ||
								current?.id !== folderId ||
								excludeIds.includes(folderId)
							}
							isPending={submitting}
							onPress={() => void handleConfirm()}
						>
							<FolderOpen className="size-4" />
							{submitting ? "正在处理…" : confirmLabel}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
