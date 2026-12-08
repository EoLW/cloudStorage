"use client";

import {
	Alert,
	Button,
	Chip,
	Input,
	Label,
	Modal,
	ProgressBar,
	Skeleton,
	Switch,
	TextField,
	Tooltip,
} from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	CirclePause,
	CirclePlay,
	Database,
	HardDrive,
	Info,
	Pencil,
	Plus,
	RefreshCw,
	RotateCcw,
	Star,
	Trash2,
	X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { DriveEmpty } from "@/components/drive/drive-empty";
import { useSession } from "@/components/session-provider";
import { api, errorMessage } from "@/lib/api";
import type { StorageConnectionInfo, SyncTaskInfo } from "@/lib/api-types";
import { formatBytes, formatPercent } from "@/lib/format";

import { ConnectionDialog } from "./connection-dialog";
import styles from "./storage-view.module.css";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

const TYPE_LABEL: Record<StorageConnectionInfo["type"], string> = {
	local: "本地存储",
	s3: "S3 兼容",
	cos: "腾讯云 COS",
	oss: "阿里云 OSS",
};

const SYNC_ACTIVE = new Set(["queued", "running"]);

function SyncRow({
	task,
	connectionName,
	canManage,
	onShowDetails,
}: {
	task: SyncTaskInfo;
	connectionName: (id: string) => string;
	canManage: boolean;
	onShowDetails: () => void;
}) {
	const queryClient = useQueryClient();
	const [busy, setBusy] = useState(false);

	async function run(action: () => Promise<unknown>) {
		setBusy(true);
		try {
			await action();
			await queryClient.invalidateQueries({ queryKey: ["storage"] });
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className={styles.syncRow}>
			<div className={styles.syncInfo}>
				<strong>
					{connectionName(task.sourceConnectionId)} →{" "}
					{connectionName(task.targetConnectionId)}
				</strong>
				<span>
					完成 {task.completed}/{task.total} · 失败 {task.failed} · 冲突{" "}
					{task.conflicts}
				</span>
			</div>
			<div className={styles.syncProgress}>
				<ProgressBar aria-label="同步进度" size="sm" value={task.progress}>
					<ProgressBar.Track>
						<ProgressBar.Fill />
					</ProgressBar.Track>
				</ProgressBar>
				<span>{formatPercent(task.progress)}</span>
			</div>
			<Chip
				color={
					task.status === "completed"
						? "success"
						: task.status === "failed"
							? "danger"
							: task.status === "cancelled"
								? "default"
								: "accent"
				}
				size="sm"
				variant="soft"
			>
				{task.status === "running"
					? "同步中"
					: task.status === "queued"
						? "排队中"
						: task.status === "paused"
							? "已暂停"
							: task.status === "completed"
								? "已完成"
								: task.status === "failed"
									? "失败"
									: "已取消"}
			</Chip>
			{canManage ? (
				<div className={`${styles.syncActions} ${styles.desktopOnly}`}>
					<Button
						isIconOnly
						aria-label="查看同步明细"
						onPress={onShowDetails}
						size="sm"
						variant="ghost"
					>
						<Info className="size-4" />
					</Button>
					{task.status === "running" || task.status === "queued" ? (
						<Tooltip>
							<Tooltip.Trigger>
								<Button
									isIconOnly
									aria-label="暂停同步"
									isDisabled={busy}
									onPress={() =>
										void run(() => api.storage.sync.pause({ id: task.id }))
									}
									size="sm"
									variant="ghost"
								>
									<CirclePause className="size-4" />
								</Button>
							</Tooltip.Trigger>
							<Tooltip.Content>暂停</Tooltip.Content>
						</Tooltip>
					) : task.status === "paused" ? (
						<Tooltip>
							<Tooltip.Trigger>
								<Button
									isIconOnly
									aria-label="继续同步"
									isDisabled={busy}
									onPress={() =>
										void run(() => api.storage.sync.resume({ id: task.id }))
									}
									size="sm"
									variant="ghost"
								>
									<CirclePlay className="size-4" />
								</Button>
							</Tooltip.Trigger>
							<Tooltip.Content>继续</Tooltip.Content>
						</Tooltip>
					) : null}
					{task.status === "failed" ? (
						<Tooltip>
							<Tooltip.Trigger>
								<Button
									isIconOnly
									aria-label="重试失败项"
									isDisabled={busy}
									onPress={() =>
										void run(() =>
											api.storage.sync.retryFailed({ id: task.id }),
										)
									}
									size="sm"
									variant="ghost"
								>
									<RotateCcw className="size-4" />
								</Button>
							</Tooltip.Trigger>
							<Tooltip.Content>重试失败项</Tooltip.Content>
						</Tooltip>
					) : null}
					{task.status !== "completed" && task.status !== "cancelled" ? (
						<Tooltip>
							<Tooltip.Trigger>
								<Button
									isIconOnly
									aria-label="取消同步"
									isDisabled={busy}
									onPress={() =>
										void run(() => api.storage.sync.cancel({ id: task.id }))
									}
									size="sm"
									variant="ghost"
								>
									<X className="size-4" />
								</Button>
							</Tooltip.Trigger>
							<Tooltip.Content>取消</Tooltip.Content>
						</Tooltip>
					) : null}
				</div>
			) : null}
			{task.error ? <p className={styles.syncError}>{task.error}</p> : null}
		</div>
	);
}

function SyncDetailDialog({
	open,
	onOpenChange,
	taskId,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	taskId: string | null;
}) {
	const detailQuery = useQuery({
		queryKey: ["storage", "sync", taskId],
		queryFn: () => api.storage.sync.get({ id: taskId ?? "" }),
		enabled: open && Boolean(taskId),
	});

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[560px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>同步明细</Modal.Heading>
						<p className="text-muted text-sm">
							每个文件的复制结果与冲突信息。失败项目可以稍后重试。
						</p>
					</Modal.Header>
					<Modal.Body className="max-h-[60svh] overflow-y-auto">
						{detailQuery.isLoading ? (
							<div className="flex flex-col gap-2" aria-busy="true">
								<Skeleton className="h-9 rounded-lg" />
								<Skeleton className="h-9 rounded-lg" />
							</div>
						) : detailQuery.data?.items.length ? (
							<div className={styles.detailList}>
								{detailQuery.data.items.map((item) => (
									<div className={styles.detailRow} key={item.nodeId}>
										<span title={item.name}>{item.name}</span>
										<code>{item.status}</code>
										{item.error ? <small>{item.error}</small> : null}
									</div>
								))}
							</div>
						) : (
							<p className={styles.muted}>暂无逐文件记录。</p>
						)}
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close">关闭</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}

export function StorageView() {
	const { user } = useSession();
	const isFounder = user?.role === "founder";
	const queryClient = useQueryClient();

	const [connectionDialog, setConnectionDialog] = useState<{
		open: boolean;
		connection: StorageConnectionInfo | null;
	}>({ open: false, connection: null });
	const [defaultTarget, setDefaultTarget] =
		useState<StorageConnectionInfo | null>(null);
	const [syncOnSwitch, setSyncOnSwitch] = useState(false);
	const [deleteTarget, setDeleteTarget] =
		useState<StorageConnectionInfo | null>(null);
	const [quota, setQuota] = useState({
		systemGb: "",
		maxFileMb: "",
		uploads: "2",
		chunks: "4",
	});
	const [quotaSubmitting, setQuotaSubmitting] = useState(false);
	const [syncSource, setSyncSource] = useState("");
	const [syncTarget, setSyncTarget] = useState("");
	const [syncDetailId, setSyncDetailId] = useState<string | null>(null);

	const storageQuery = useQuery({
		queryKey: ["storage", "list"],
		queryFn: () => api.storage.list(),
	});
	const statusQuery = useQuery({
		queryKey: ["storage", "status"],
		queryFn: () => api.storage.status(),
		refetchInterval: 5000,
	});
	const syncQuery = useQuery({
		queryKey: ["storage", "sync"],
		queryFn: () => api.storage.sync.list(),
		refetchInterval: (query) =>
			(query.state.data?.items ?? []).some((task) =>
				SYNC_ACTIVE.has(task.status),
			)
				? 3000
				: false,
	});
	const settingsQuery = useQuery({
		queryKey: ["settings"],
		queryFn: () => api.settings.get(),
		retry: false,
	});
	const healthQuery = useQuery({
		queryKey: ["settings", "health"],
		queryFn: () => api.settings.health(),
		refetchInterval: 30_000,
		retry: false,
	});

	useEffect(() => {
		const quotaSettings = settingsQuery.data?.quota;
		if (!quotaSettings) {
			return;
		}
		setQuota({
			systemGb: quotaSettings.systemQuotaBytes
				? String(quotaSettings.systemQuotaBytes / GB)
				: "",
			maxFileMb: quotaSettings.maxFileSizeBytes
				? String(quotaSettings.maxFileSizeBytes / MB)
				: "",
			uploads: String(quotaSettings.maxConcurrentUploads ?? 2),
			chunks: String(quotaSettings.maxConcurrentChunks ?? 4),
		});
	}, [settingsQuery.data]);

	const connections = storageQuery.data?.items ?? [];
	const usage = storageQuery.data?.usage;
	const syncTasks = syncQuery.data?.items ?? [];

	useEffect(() => {
		if (connections.length < 2 || (syncSource && syncTarget)) {
			return;
		}
		setSyncSource((current) => current || connections[0]?.id || "");
		setSyncTarget((current) => current || connections[1]?.id || "");
	}, [connections, syncSource, syncTarget]);

	async function startSync() {
		if (!syncSource || !syncTarget || syncSource === syncTarget) {
			toast.error("请选择不同的源连接和目标连接");
			return;
		}
		try {
			await api.storage.sync.start({
				sourceConnectionId: syncSource,
				targetConnectionId: syncTarget,
			});
			toast.success("同步任务已开始");
			await queryClient.invalidateQueries({ queryKey: ["storage"] });
		} catch (error) {
			toast.error(errorMessage(error));
		}
	}
	const connectionName = (id: string) =>
		connections.find((item) => item.id === id)?.name ?? "未知连接";

	async function setDefault() {
		if (!defaultTarget) {
			return;
		}
		try {
			const result = await api.storage.setDefault({
				id: defaultTarget.id,
				sync: syncOnSwitch,
			});
			toast.success(
				syncOnSwitch && result.syncTask
					? "默认连接已切换，同步任务已开始"
					: "默认连接已切换",
			);
			setDefaultTarget(null);
			setSyncOnSwitch(false);
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: ["storage"] }),
				queryClient.invalidateQueries({ queryKey: ["files"] }),
			]);
		} catch (error) {
			toast.error(errorMessage(error));
		}
	}

	async function saveQuota() {
		setQuotaSubmitting(true);
		try {
			await api.settings.updateQuota({
				systemQuotaBytes: quota.systemGb.trim()
					? Math.round(Number(quota.systemGb) * GB)
					: null,
				maxFileSizeBytes: quota.maxFileMb.trim()
					? Math.round(Number(quota.maxFileMb) * MB)
					: null,
				maxConcurrentUploads: Math.max(1, Number(quota.uploads) || 1),
				maxConcurrentChunks: Math.max(1, Number(quota.chunks) || 1),
			});
			toast.success("配额与并发设置已保存");
			await queryClient.invalidateQueries({ queryKey: ["settings"] });
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			setQuotaSubmitting(false);
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<div>
					<h1>存储</h1>
					<p>逻辑文件空间与物理连接解耦，任意时刻只有一个默认连接。</p>
				</div>
				<div className={styles.headerActions}>
					<Button
						onPress={() => void storageQuery.refetch()}
						size="sm"
						variant="secondary"
					>
						<RefreshCw className="size-4" />
						刷新
					</Button>
					{isFounder ? (
						<Button
							className={styles.desktopOnly}
							onPress={() =>
								setConnectionDialog({ open: true, connection: null })
							}
							size="sm"
						>
							<Plus className="size-4" />
							新增连接
						</Button>
					) : null}
				</div>
			</header>

			{!isFounder ? (
				<Alert status="accent">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>只读视图</Alert.Title>
						<Alert.Description>
							只有创始人管理员可以修改存储连接和同步策略。
						</Alert.Description>
					</Alert.Content>
				</Alert>
			) : null}

			<div className={styles.mobileNotice}>
				存储连接与同步属于高风险设置，请在桌面端完成修改。
			</div>

			{statusQuery.data?.readOnly ? (
				<Alert status="warning">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>同步未完成，文件空间只读</Alert.Title>
						<Alert.Description>
							初始同步完成前会禁止上传、移动、复制、重命名和删除。
							{statusQuery.data.syncTask
								? ` 当前进度 ${formatPercent(statusQuery.data.syncTask.progress)}。`
								: ""}
						</Alert.Description>
					</Alert.Content>
				</Alert>
			) : null}

			{usage ? (
				<div className={styles.usageCard}>
					<div className={styles.usageTop}>
						<span className={styles.usageIcon}>
							<HardDrive className="size-5" />
						</span>
						<div>
							<strong>{formatBytes(usage.usedBytes)}</strong>
							<span>
								{usage.quotaBytes
									? `已使用 / ${formatBytes(usage.quotaBytes)}`
									: "已使用容量"}
							</span>
						</div>
						<span className={styles.usagePercent}>
							{usage.quotaBytes
								? formatPercent((usage.usedBytes / usage.quotaBytes) * 100)
								: "未限制"}
						</span>
					</div>
					<ProgressBar
						aria-label="存储使用量"
						size="md"
						value={
							usage.quotaBytes ? (usage.usedBytes / usage.quotaBytes) * 100 : 0
						}
					>
						<ProgressBar.Track>
							<ProgressBar.Fill />
						</ProgressBar.Track>
					</ProgressBar>
				</div>
			) : null}

			<div className={styles.sectionHeader}>
				<h2>存储连接</h2>
				<span>{connections.length} 个连接</span>
			</div>

			{storageQuery.isLoading ? (
				<div className={styles.loading} aria-busy="true">
					<Skeleton className="h-16 rounded-xl" />
					<Skeleton className="h-16 rounded-xl" />
				</div>
			) : connections.length === 0 ? (
				<DriveEmpty
					description="安装流程通常会创建一个本地连接。"
					icon={<Database className="size-7" />}
					title="暂无存储连接"
				/>
			) : (
				<div className={styles.connectionList}>
					{connections.map((connection) => (
						<article className={styles.connection} key={connection.id}>
							<div className={styles.connectionMain}>
								<span className={styles.connectionIcon}>
									{connection.type === "local" ? (
										<HardDrive className="size-5" />
									) : (
										<Database className="size-5" />
									)}
								</span>
								<div className={styles.connectionInfo}>
									<div className={styles.connectionName}>
										<strong>{connection.name}</strong>
										{connection.isDefault ? (
											<Chip color="accent" size="sm" variant="soft">
												<Star className="size-3" />
												默认连接
											</Chip>
										) : null}
										{!connection.enabled ? (
											<Chip size="sm" variant="soft">
												已停用
											</Chip>
										) : null}
									</div>
									<span>
										{TYPE_LABEL[connection.type]} · 基础路径{" "}
										{connection.basePath || "/"}
										{connection.bucket ? ` · ${connection.bucket}` : ""}
										{connection.quotaBytes
											? ` · 配额 ${formatBytes(connection.quotaBytes)}`
											: ""}
									</span>
									{connection.accessKeyMasked ? (
										<code className={styles.masked}>
											Access Key: {connection.accessKeyMasked}
										</code>
									) : null}
								</div>
							</div>
							<div
								className={`${styles.connectionActions} ${styles.desktopOnly}`}
							>
								{isFounder ? (
									<>
										{!connection.isDefault ? (
											<Button
												onPress={() => {
													setDefaultTarget(connection);
													setSyncOnSwitch(false);
												}}
												size="sm"
												variant="secondary"
											>
												设为默认
											</Button>
										) : null}
										<Tooltip>
											<Tooltip.Trigger>
												<Button
													isIconOnly
													aria-label="编辑连接"
													onPress={() =>
														setConnectionDialog({ open: true, connection })
													}
													size="sm"
													variant="ghost"
												>
													<Pencil className="size-4" />
												</Button>
											</Tooltip.Trigger>
											<Tooltip.Content>编辑</Tooltip.Content>
										</Tooltip>
										<Tooltip>
											<Tooltip.Trigger>
												<Button
													isIconOnly
													aria-label="删除连接"
													isDisabled={connection.isDefault}
													onPress={() => setDeleteTarget(connection)}
													size="sm"
													variant="ghost"
												>
													<Trash2 className="text-danger size-4" />
												</Button>
											</Tooltip.Trigger>
											<Tooltip.Content>
												{connection.isDefault
													? "默认连接不能删除"
													: "删除连接（不会删除远端对象）"}
											</Tooltip.Content>
										</Tooltip>
									</>
								) : (
									<span className={styles.muted}>只读</span>
								)}
							</div>
						</article>
					))}
				</div>
			)}

			<div className={styles.sectionHeader}>
				<h2>同步任务</h2>
				<span>单向复制，保留源对象</span>
			</div>
			{isFounder && connections.length > 1 ? (
				<div className={`${styles.syncStart} ${styles.desktopOnly}`}>
					<span>手动发起同步：</span>
					<select
						aria-label="源连接"
						className={styles.nativeSelect}
						onChange={(event) => setSyncSource(event.target.value)}
						value={syncSource}
					>
						{connections.map((connection) => (
							<option key={connection.id} value={connection.id}>
								{connection.name}
							</option>
						))}
					</select>
					<span>→</span>
					<select
						aria-label="目标连接"
						className={styles.nativeSelect}
						onChange={(event) => setSyncTarget(event.target.value)}
						value={syncTarget}
					>
						{connections.map((connection) => (
							<option key={connection.id} value={connection.id}>
								{connection.name}
							</option>
						))}
					</select>
					<Button
						onPress={() => void startSync()}
						size="sm"
						variant="secondary"
					>
						开始同步
					</Button>
				</div>
			) : null}
			{syncTasks.length === 0 ? (
				<p className={styles.emptySync}>
					尚无同步任务。切换默认连接时可选择立即同步，或在下方重新发起。
				</p>
			) : (
				<div className={styles.syncList}>
					{syncTasks.map((task) => (
						<SyncRow
							canManage={isFounder}
							connectionName={connectionName}
							key={task.id}
							onShowDetails={() => setSyncDetailId(task.id)}
							task={task}
						/>
					))}
				</div>
			)}

			{isFounder ? (
				<>
					<div className={styles.sectionHeader}>
						<h2>配额与并发</h2>
						<span>对新的上传立即生效</span>
					</div>
					<div className={styles.quotaCard}>
						<div className={styles.quotaGrid}>
							<TextField
								name="systemQuota"
								type="number"
								value={quota.systemGb}
								onChange={(value) =>
									setQuota((current) => ({ ...current, systemGb: value }))
								}
							>
								<Label>系统配额（GB，留空不限制）</Label>
								<Input fullWidth min={0} placeholder="不限制" type="number" />
							</TextField>
							<TextField
								name="maxFile"
								type="number"
								value={quota.maxFileMb}
								onChange={(value) =>
									setQuota((current) => ({ ...current, maxFileMb: value }))
								}
							>
								<Label>单文件上限（MB，留空不限制）</Label>
								<Input fullWidth min={0} placeholder="不限制" type="number" />
							</TextField>
							<TextField
								name="uploads"
								type="number"
								value={quota.uploads}
								onChange={(value) =>
									setQuota((current) => ({ ...current, uploads: value }))
								}
							>
								<Label>上传并发数</Label>
								<Input fullWidth min={1} type="number" />
							</TextField>
							<TextField
								name="chunks"
								type="number"
								value={quota.chunks}
								onChange={(value) =>
									setQuota((current) => ({ ...current, chunks: value }))
								}
							>
								<Label>分片并发数</Label>
								<Input fullWidth min={1} type="number" />
							</TextField>
						</div>
						<div className={styles.quotaFooter}>
							<Button
								isPending={quotaSubmitting}
								onPress={() => void saveQuota()}
							>
								{quotaSubmitting ? "正在保存…" : "保存配额设置"}
							</Button>
						</div>
					</div>

					<div className={styles.sectionHeader}>
						<h2>健康检查</h2>
						<span>{healthQuery.data ? "最近一次探测" : "无法获取"}</span>
					</div>
					<div className={styles.healthRow}>
						{(
							[
								["web", "Web"],
								["database", "数据库"],
								["redis", "Redis"],
								["storage", "存储"],
								["queue", "队列"],
							] as const
						).map(([key, label]) => (
							<span
								className={`${styles.healthItem} ${healthQuery.data?.[key] ? styles.healthOk : styles.healthBad}`}
								key={key}
							>
								{label}
							</span>
						))}
					</div>
				</>
			) : null}

			<SyncDetailDialog
				onOpenChange={(open) => {
					if (!open) {
						setSyncDetailId(null);
					}
				}}
				open={Boolean(syncDetailId)}
				taskId={syncDetailId}
			/>

			<ConnectionDialog
				connection={connectionDialog.connection}
				onOpenChange={(open) =>
					setConnectionDialog({
						open,
						connection: open ? connectionDialog.connection : null,
					})
				}
				open={connectionDialog.open}
			/>

			<Modal.Backdrop
				isOpen={Boolean(defaultTarget)}
				onOpenChange={(open) => {
					if (!open) {
						setDefaultTarget(null);
					}
				}}
			>
				<Modal.Container>
					<Modal.Dialog className="sm:max-w-[460px]">
						<Modal.CloseTrigger />
						<Modal.Header>
							<Modal.Heading>切换默认连接</Modal.Heading>
							<p className="text-muted text-sm">
								切换后文件空间将指向「{defaultTarget?.name}
								」。旧连接中的对象会保留。
							</p>
						</Modal.Header>
						<Modal.Body className="flex flex-col gap-3">
							<Switch isSelected={syncOnSwitch} onChange={setSyncOnSwitch}>
								<Switch.Content>
									<Switch.Control>
										<Switch.Thumb />
									</Switch.Control>
									立即开始单向同步
								</Switch.Content>
							</Switch>
							<p className="text-muted text-xs leading-6">
								开启后会把旧连接中缺失的对象复制到新连接；同步未完成期间文件空间只读。也可以稍后手动同步。
							</p>
						</Modal.Body>
						<Modal.Footer>
							<Button slot="close" variant="secondary">
								取消
							</Button>
							<Button onPress={() => void setDefault()}>切换默认连接</Button>
						</Modal.Footer>
					</Modal.Dialog>
				</Modal.Container>
			</Modal.Backdrop>

			<ConfirmDialog
				danger
				description="删除连接配置不会删除云厂商桶内的对象。仍被文件引用或作为默认连接时，服务端会拒绝删除。"
				onConfirm={async () => {
					if (!deleteTarget) {
						return;
					}
					await api.storage.delete({ id: deleteTarget.id });
					toast.success("连接已删除");
					setDeleteTarget(null);
					await queryClient.invalidateQueries({ queryKey: ["storage"] });
				}}
				onOpenChange={(open) => {
					if (!open) {
						setDeleteTarget(null);
					}
				}}
				open={Boolean(deleteTarget)}
				title="删除存储连接"
				confirmLabel="删除连接"
			/>
		</section>
	);
}
