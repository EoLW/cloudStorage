"use client";

import {
	Alert,
	Button,
	Label,
	ListBox,
	Modal,
	Select,
	Spinner,
} from "@heroui/react";
import { FilePlus2, FolderPlus, UploadCloud } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { errorMessage } from "@/lib/api";
import {
	collectDroppedItems,
	containsDirectoryItems,
	type DirectorySelection,
	isFileSystemAccessBlocked,
	pickDirectoryWithHandles,
	pickFilesWithHandles,
	selectionFromFileList,
	supportsDirectoryPicker,
	supportsFileSystemAccess,
} from "@/lib/fs-access";
import styles from "./upload-dialog.module.css";
import { useUploads } from "./upload-provider";

const CONFLICT_OPTIONS = [
	{ id: "keepBoth", label: "保留两者（自动追加后缀）" },
	{ id: "overwrite", label: "覆盖同名文件（旧文件进入回收站）" },
	{ id: "skip", label: "跳过同名文件" },
] as const;

export function UploadDialog() {
	const {
		dialogOpen,
		closeDialog,
		enqueueSelection,
		enqueuing,
		conflict,
		setConflict,
		dialogTarget,
	} = useUploads();
	const [dragging, setDragging] = useState(false);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const folderInputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!dialogOpen) {
			return;
		}
		const input = folderInputRef.current;
		if (input) {
			input.setAttribute("webkitdirectory", "");
			input.setAttribute("directory", "");
		}
	}, [dialogOpen]);

	function submitSelection(selection: DirectorySelection) {
		if (selection.files.length === 0 && selection.folders.length === 0) {
			toast.info("没有检测到可上传的文件");
			return;
		}
		closeDialog();
		void enqueueSelection(selection);
	}

	function warnHandleFallback() {
		if (!isFileSystemAccessBlocked()) {
			return;
		}
		toast.info("当前环境无法读取持久文件句柄，已切换为普通文件选择");
	}

	async function handlePickFiles() {
		try {
			const picked = await pickFilesWithHandles();
			if (picked === null) {
				warnHandleFallback();
				fileInputRef.current?.click();
				return;
			}
			if (picked.length === 0) {
				return;
			}
			submitSelection({
				files: picked.map(({ file, handle }) => ({
					file,
					path: file.name,
					handle,
				})),
				folders: [],
			});
		} catch (error) {
			if ((error as DOMException)?.name === "AbortError") {
				return;
			}
			toast.error(errorMessage(error));
		}
	}

	async function handlePickFolder() {
		try {
			if (!supportsDirectoryPicker()) {
				folderInputRef.current?.click();
				return;
			}
			const selection = await pickDirectoryWithHandles();
			if (selection === null) {
				warnHandleFallback();
				folderInputRef.current?.click();
				return;
			}
			submitSelection(selection);
		} catch (error) {
			if ((error as DOMException)?.name === "AbortError") {
				return;
			}
			toast.error(errorMessage(error));
		}
	}

	async function handleDrop(event: React.DragEvent<HTMLDivElement>) {
		event.preventDefault();
		setDragging(false);
		const transfer = event.dataTransfer;
		if (!transfer) {
			return;
		}
		// DataTransfer 在事件结束前才有效，先同步判断是否包含目录。
		const droppedFolder = containsDirectoryItems(transfer.items);
		try {
			const selection = await collectDroppedItems(transfer.items);
			if (selection.files.length === 0) {
				if (droppedFolder) {
					toast.info("当前环境无法读取文件夹内容，请改用「选择文件夹」");
					return;
				}
				submitSelection(selectionFromFileList(transfer.files));
			} else {
				submitSelection(selection);
			}
		} catch (error) {
			toast.error(errorMessage(error));
		}
	}

	return (
		<Modal.Backdrop
			isOpen={dialogOpen}
			onOpenChange={(open) => {
				if (!open) {
					closeDialog();
				}
			}}
		>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[560px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>上传到「{dialogTarget.name}」</Modal.Heading>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-4">
						<section
							aria-label="上传拖放区域"
							className={`${styles.dropzone} ${dragging ? styles.dropzoneActive : ""}`}
							onDragEnter={(event) => {
								event.preventDefault();
								setDragging(true);
							}}
							onDragLeave={(event) => {
								event.preventDefault();
								setDragging(false);
							}}
							onDragOver={(event) => event.preventDefault()}
							onDrop={handleDrop}
						>
							<span className={styles.dropIcon}>
								<UploadCloud className="size-6" strokeWidth={1.7} />
							</span>
							<div className={styles.dropCopy}>
								<strong>拖拽或选择文件、文件夹</strong>
								<span>支持多选，保留文件夹层级与空目录</span>
							</div>
							<div className={styles.dropActions}>
								<Button
									onPress={() => void handlePickFiles()}
									size="sm"
									variant="secondary"
								>
									<FilePlus2 className="size-4" />
									选择文件
								</Button>
								<Button
									onPress={() => void handlePickFolder()}
									size="sm"
									variant="tertiary"
								>
									<FolderPlus className="size-4" />
									选择文件夹
								</Button>
							</div>
						</section>

						<Select
							className="w-full"
							selectedKey={conflict}
							onSelectionChange={(key) => {
								if (key) {
									setConflict(key as typeof conflict);
								}
							}}
						>
							<Label>遇到同名文件</Label>
							<Select.Trigger>
								<Select.Value />
								<Select.Indicator />
							</Select.Trigger>
							<Select.Popover>
								<ListBox>
									{CONFLICT_OPTIONS.map((option) => (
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

						{!supportsFileSystemAccess() ? (
							<Alert status="warning">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>刷新后需要重新选择文件</Alert.Title>
									<Alert.Description>
										当前浏览器不支持持久文件句柄。上传中断或刷新后，请重新选择原文件，从已确认的断点继续。
									</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}

						{enqueuing ? (
							<div className="text-muted flex items-center gap-2 text-sm">
								<Spinner size="sm" />
								正在创建上传任务…
							</div>
						) : null}

						<input
							hidden
							multiple
							onChange={(event) => {
								if (event.target.files) {
									submitSelection(selectionFromFileList(event.target.files));
									event.target.value = "";
								}
							}}
							ref={fileInputRef}
							type="file"
						/>
						<input
							hidden
							multiple
							onChange={(event) => {
								if (event.target.files) {
									submitSelection(selectionFromFileList(event.target.files));
									event.target.value = "";
								}
							}}
							ref={folderInputRef}
							type="file"
						/>
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
