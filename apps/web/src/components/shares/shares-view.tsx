"use client";

import {
	Alert,
	Button,
	Checkbox,
	Chip,
	Input,
	Label,
	ListBox,
	Modal,
	Select,
	Skeleton,
	TextField,
	Tooltip,
} from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Copy,
	Eraser,
	FileText,
	Folder,
	Link2,
	Pencil,
	ShieldCheck,
	Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { PasswordField } from "@/components/auth/password-field";
import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { DriveEmpty } from "@/components/drive/drive-empty";
import { api, errorMessage, resolveSharePageUrl } from "@/lib/api";
import type { ShareExpiry, ShareInfo } from "@/lib/api-types";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import { recallShareLink, rememberShareLink } from "@/lib/share-link-store";

import styles from "./shares-view.module.css";

const EXPIRY_OPTIONS: { id: "keep" | ShareExpiry | "custom"; label: string }[] =
	[
		{ id: "keep", label: "保持当前有效期" },
		{ id: "30m", label: "30 分钟" },
		{ id: "today", label: "今天 23:59" },
		{ id: "7d", label: "7 天" },
		{ id: "30d", label: "30 天" },
		{ id: "forever", label: "永久有效" },
		{ id: "custom", label: "自定义天数" },
	];

function statusOf(share: ShareInfo) {
	if (share.revokedAt) {
		return { label: "已撤销", color: "default" as const };
	}
	if (share.expired) {
		return { label: "已过期", color: "warning" as const };
	}
	return { label: "有效", color: "success" as const };
}

function ShareEditDialog({
	share,
	open,
	onOpenChange,
}: {
	share: ShareInfo | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const queryClient = useQueryClient();
	const [expiresIn, setExpiresIn] = useState<"keep" | ShareExpiry | "custom">(
		"keep",
	);
	const [customDays, setCustomDays] = useState("7");
	const [password, setPassword] = useState("");
	const [removePassword, setRemovePassword] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (open) {
			setExpiresIn("keep");
			setCustomDays("7");
			setPassword("");
			setRemovePassword(false);
			setError(null);
		}
	}, [open]);

	async function handleSubmit() {
		if (!share) {
			return;
		}
		if (!removePassword && password && password.length < 8) {
			setError("分享密码至少 8 个字符");
			return;
		}
		let expiryPayload: ShareExpiry | undefined;
		if (expiresIn === "custom") {
			const days = Number(customDays);
			if (!Number.isInteger(days) || days < 1 || days > 3650) {
				setError("自定义有效期需为 1 到 3650 天之间的整数");
				return;
			}
			expiryPayload = days;
		} else if (expiresIn !== "keep") {
			expiryPayload = expiresIn;
		}
		setSubmitting(true);
		setError(null);
		try {
			await api.shares.update({
				id: share.id,
				expiresIn: expiryPayload,
				password: removePassword ? null : password ? password : undefined,
			});
			toast.success("分享设置已更新");
			await queryClient.invalidateQueries({ queryKey: ["shares"] });
			onOpenChange(false);
		} catch (updateError) {
			setError(errorMessage(updateError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[480px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>修改分享设置</Modal.Heading>
						<p className="text-muted text-sm">
							{share ? `「${share.displayName || share.nodeName}」` : ""}
							修改后旧访客会话按规则失效。
						</p>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-4">
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>更新失败</Alert.Title>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
						<Select
							className="w-full"
							selectedKey={String(expiresIn)}
							onSelectionChange={(key) => {
								if (key) {
									setExpiresIn(key as "keep" | ShareExpiry);
								}
							}}
						>
							<Label>新的有效期</Label>
							<Select.Trigger>
								<Select.Value />
								<Select.Indicator />
							</Select.Trigger>
							<Select.Popover>
								<ListBox>
									{EXPIRY_OPTIONS.map((option) => (
										<ListBox.Item
											id={String(option.id)}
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
						{expiresIn === "custom" ? (
							<TextField
								name="customDays"
								type="number"
								value={customDays}
								onChange={setCustomDays}
							>
								<Label>有效期天数</Label>
								<Input fullWidth min={1} max={3650} type="number" />
							</TextField>
						) : null}
						<div className="flex items-center gap-2">
							<Checkbox
								isSelected={removePassword}
								onChange={setRemovePassword}
							>
								<Checkbox.Content>
									<Checkbox.Control>
										<Checkbox.Indicator />
									</Checkbox.Control>
									移除访问密码
								</Checkbox.Content>
							</Checkbox>
						</div>
						{!removePassword ? (
							<PasswordField
								description="留空表示保留现有密码；填写则重置为新密码。"
								isRequired={false}
								label="重置访问密码"
								name="sharePassword"
								onChange={setPassword}
								placeholder="留空保持不变"
								value={password}
							/>
						) : null}
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button isPending={submitting} onPress={() => void handleSubmit()}>
							{submitting ? "正在保存…" : "保存设置"}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}

export function SharesView() {
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState<ShareInfo | null>(null);
	const [revokeShare, setRevokeShare] = useState<ShareInfo | null>(null);
	const [purgeShare, setPurgeShare] = useState<ShareInfo | null>(null);
	const [showRevoked, setShowRevoked] = useState(false);

	const sharesQuery = useQuery({
		queryKey: ["shares"],
		queryFn: () => api.shares.list(),
	});

	const items = sharesQuery.data?.items ?? [];
	const revokedCount = useMemo(
		() => items.filter((share) => share.revokedAt).length,
		[items],
	);
	const visibleItems = useMemo(
		() => (showRevoked ? items : items.filter((share) => !share.revokedAt)),
		[items, showRevoked],
	);

	async function copyLink(share: ShareInfo) {
		// 已撤销的链接必然失效，不提供复制，也不触发重新生成。
		if (share.revokedAt) {
			toast.info("分享已撤销，链接无法使用。如需继续共享请重新创建。");
			return;
		}
		const existing = recallShareLink(share.id);
		if (existing) {
			const normalized = resolveSharePageUrl(existing);
			if (normalized) {
				if (normalized !== existing) {
					rememberShareLink(share.id, normalized);
				}
				await writeClipboard(normalized);
				return;
			}
		}
		// 令牌只以哈希保存，历史链接无法恢复；重新生成会立即替换旧链接。
		const confirmed = window.confirm(
			"出于安全考虑，旧链接无法还原。是否重新生成一个新链接？生成后旧链接立即失效。",
		);
		if (!confirmed) {
			return;
		}
		try {
			const result = await api.shares.rotateToken({ id: share.id });
			const resolvedUrl = resolveSharePageUrl(result.url, result.token);
			rememberShareLink(share.id, resolvedUrl);
			await writeClipboard(resolvedUrl);
			await queryClient.invalidateQueries({ queryKey: ["shares"] });
		} catch (error) {
			toast.error(errorMessage(error));
		}
	}

	async function writeClipboard(url: string) {
		try {
			await navigator.clipboard.writeText(url);
			toast.success("链接已复制");
		} catch {
			toast.error("复制失败，请手动复制链接");
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<div>
					<h1>分享管理</h1>
					<p>查看访问与下载统计，调整有效期、重置密码或撤销链接。</p>
				</div>
				<div className={styles.headerActions}>
					{revokedCount > 0 ? (
						<Checkbox
							isSelected={showRevoked}
							onChange={setShowRevoked}
							className={styles.revokedToggle}
						>
							<Checkbox.Content>
								<Checkbox.Control>
									<Checkbox.Indicator />
								</Checkbox.Control>
								显示已撤销（{revokedCount}）
							</Checkbox.Content>
						</Checkbox>
					) : null}
					<Button
						onPress={() => void sharesQuery.refetch()}
						size="sm"
						variant="secondary"
					>
						刷新
					</Button>
				</div>
			</header>

			{sharesQuery.isError ? (
				<Alert status="danger">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>无法加载分享</Alert.Title>
						<Alert.Description>
							{errorMessage(sharesQuery.error)}
						</Alert.Description>
					</Alert.Content>
				</Alert>
			) : sharesQuery.isLoading ? (
				<div className={styles.loading} aria-busy="true">
					<Skeleton className="h-12 rounded-lg" />
					<Skeleton className="h-12 rounded-lg" />
					<Skeleton className="h-12 rounded-lg" />
				</div>
			) : visibleItems.length === 0 ? (
				<DriveEmpty
					description={
						items.length > 0
							? "当前只有已撤销的记录。勾选「显示已撤销」可以查看或清理。"
							: "在文件操作菜单中选择“分享”即可创建只读链接。"
					}
					icon={<Link2 className="size-7" strokeWidth={1.6} />}
					title={items.length > 0 ? "没有有效的分享链接" : "还没有分享链接"}
				/>
			) : (
				<div className={styles.tableWrap}>
					<table className={styles.table}>
						<thead>
							<tr>
								<th>对象</th>
								<th>保护</th>
								<th>有效期</th>
								<th>状态</th>
								<th className={styles.numeric}>访问</th>
								<th className={styles.numeric}>下载</th>
								<th>最近访问</th>
								<th aria-label="操作" />
							</tr>
						</thead>
						<tbody>
							{visibleItems.map((share) => {
								const status = statusOf(share);
								return (
									<tr key={share.id}>
										<td>
											<div className={styles.object}>
												<div className={styles.objectTitle}>
													{share.nodeType === "folder" ? (
														<Folder
															aria-label="文件夹"
															className="text-muted size-3.5 shrink-0"
															role="img"
														/>
													) : (
														<FileText
															aria-label="文件"
															className="text-muted size-3.5 shrink-0"
															role="img"
														/>
													)}
													<span
														className={styles.objectName}
														title={share.displayName || share.nodeName}
													>
														{share.displayName || share.nodeName}
													</span>
												</div>
												<span className={styles.objectMeta}>
													创建于 {formatDateTime(share.createdAt)}
												</span>
											</div>
										</td>
										<td>
											{share.hasPassword ? (
												<span className={styles.passwordTag}>
													<ShieldCheck className="size-3.5" />
													密码
												</span>
											) : (
												<span className={styles.muted}>公开</span>
											)}
										</td>
										<td className={styles.muted}>
											{share.expiresAt
												? formatDateTime(share.expiresAt)
												: "永久"}
										</td>
										<td>
											<Chip color={status.color} size="sm" variant="soft">
												{status.label}
											</Chip>
										</td>
										<td className={styles.numeric}>{share.accessCount}</td>
										<td className={styles.numeric}>{share.downloadCount}</td>
										<td className={styles.muted}>
											{formatRelativeTime(share.lastAccessedAt)}
										</td>
										<td className={styles.actions}>
											<Tooltip>
												<Tooltip.Trigger>
													<Button
														isIconOnly
														aria-label="复制链接"
														isDisabled={Boolean(share.revokedAt)}
														onPress={() => void copyLink(share)}
														size="sm"
														variant="ghost"
													>
														<Copy className="size-4" />
													</Button>
												</Tooltip.Trigger>
												<Tooltip.Content>
													{share.revokedAt ? "分享已撤销" : "复制链接"}
												</Tooltip.Content>
											</Tooltip>
											{share.revokedAt ? (
												<Tooltip>
													<Tooltip.Trigger>
														<Button
															isIconOnly
															aria-label="删除记录"
															onPress={() => setPurgeShare(share)}
															size="sm"
															variant="ghost"
														>
															<Eraser className="text-danger size-4" />
														</Button>
													</Tooltip.Trigger>
													<Tooltip.Content>删除记录</Tooltip.Content>
												</Tooltip>
											) : (
												<>
													<Tooltip>
														<Tooltip.Trigger>
															<Button
																isIconOnly
																aria-label="修改分享设置"
																onPress={() => setEditing(share)}
																size="sm"
																variant="ghost"
															>
																<Pencil className="size-4" />
															</Button>
														</Tooltip.Trigger>
														<Tooltip.Content>修改有效期或密码</Tooltip.Content>
													</Tooltip>
													<Tooltip>
														<Tooltip.Trigger>
															<Button
																isIconOnly
																aria-label="撤销分享"
																onPress={() => setRevokeShare(share)}
																size="sm"
																variant="ghost"
															>
																<Trash2 className="text-danger size-4" />
															</Button>
														</Tooltip.Trigger>
														<Tooltip.Content>撤销分享</Tooltip.Content>
													</Tooltip>
												</>
											)}
										</td>
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			)}

			<ShareEditDialog
				onOpenChange={(open) => {
					if (!open) {
						setEditing(null);
					}
				}}
				open={Boolean(editing)}
				share={editing}
			/>

			<ConfirmDialog
				danger
				description="撤销后，所有访问者将立即无法继续浏览或下载。"
				onConfirm={async () => {
					if (!revokeShare) {
						return;
					}
					await api.shares.revoke({ id: revokeShare.id });
					toast.success("分享已撤销，可在「显示已撤销」中查看或删除记录");
					setRevokeShare(null);
					await queryClient.invalidateQueries({ queryKey: ["shares"] });
				}}
				onOpenChange={(open) => {
					if (!open) {
						setRevokeShare(null);
					}
				}}
				open={Boolean(revokeShare)}
				title="撤销分享链接"
				confirmLabel="撤销"
			/>

			<ConfirmDialog
				danger
				description="删除后这条记录将从列表中移除，访问与下载统计一并清除。此操作不可恢复。"
				onConfirm={async () => {
					if (!purgeShare) {
						return;
					}
					try {
						await api.shares.purge({ id: purgeShare.id });
						toast.success("记录已删除");
						setPurgeShare(null);
						await queryClient.invalidateQueries({ queryKey: ["shares"] });
					} catch (error) {
						toast.error(errorMessage(error));
					}
				}}
				onOpenChange={(open) => {
					if (!open) {
						setPurgeShare(null);
					}
				}}
				open={Boolean(purgeShare)}
				title="删除分享记录"
				confirmLabel="删除"
			/>
		</section>
	);
}
