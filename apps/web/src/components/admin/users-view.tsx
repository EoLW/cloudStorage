"use client";

import {
	Alert,
	Avatar,
	Button,
	Chip,
	Input,
	Label,
	Modal,
	Skeleton,
	Switch,
	TextField,
	Tooltip,
} from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	Copy,
	MailPlus,
	ShieldCheck,
	Trash2,
	UserRoundCog,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { useSession } from "@/components/session-provider";
import { api, errorMessage } from "@/lib/api";
import type { AdminInvite, AdminUser } from "@/lib/api-types";
import { formatDateTime, formatRelativeTime, initialsOf } from "@/lib/format";
import { href } from "@/lib/href";

import styles from "./admin.module.css";

type InviteCreatedResult =
	| { mode: "email"; email: string }
	| { mode: "temporary_password"; email: string; temporaryPassword: string };

function InviteDialog({
	open,
	onOpenChange,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated: (result: InviteCreatedResult) => void;
}) {
	const [email, setEmail] = useState("");
	const [name, setName] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (open) {
			setEmail("");
			setName("");
			setError(null);
		}
	}, [open]);

	async function handleInvite() {
		const targetEmail = email.trim();
		if (!targetEmail) {
			setError("请输入邀请邮箱");
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			const result = await api.admin.invite({
				email: targetEmail,
				name: name.trim() || undefined,
			});
			if (result.mode === "temporary_password") {
				onCreated({
					mode: "temporary_password",
					email: targetEmail,
					temporaryPassword: result.temporaryPassword,
				});
			} else {
				onCreated({
					mode: "email",
					email: targetEmail,
				});
			}
			onOpenChange(false);
		} catch (inviteError) {
			setError(errorMessage(inviteError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[460px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>邀请管理员</Modal.Heading>
						<p className="text-muted text-sm">
							已配置 SMTP 时发送 24 小时有效的 6
							位数字验证码；未配置时生成一次性临时密码。
						</p>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-3">
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
						<TextField
							isRequired
							name="email"
							type="email"
							value={email}
							onChange={setEmail}
						>
							<Label>邀请邮箱</Label>
							<Input autoFocus fullWidth placeholder="name@example.com" />
						</TextField>
						<TextField name="name" value={name} onChange={setName}>
							<Label>显示名称（可选）</Label>
							<Input fullWidth placeholder="新管理员的展示名称" />
						</TextField>
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button isPending={submitting} onPress={() => void handleInvite()}>
							<MailPlus className="size-4" />
							{submitting ? "正在邀请…" : "发送邀请"}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}

export function AdminUsersView() {
	const { user, refresh } = useSession();
	const router = useRouter();
	const queryClient = useQueryClient();
	const [inviteOpen, setInviteOpen] = useState(false);
	const [inviteResult, setInviteResult] = useState<InviteCreatedResult | null>(
		null,
	);
	const [deleteTarget, setDeleteTarget] = useState<AdminUser | null>(null);
	const [revokeInvite, setRevokeInvite] = useState<AdminInvite | null>(null);
	const [transferTarget, setTransferTarget] = useState<AdminUser | null>(null);
	const [transferPassword, setTransferPassword] = useState("");
	const [transferConfirm, setTransferConfirm] = useState(false);
	const [transferError, setTransferError] = useState<string | null>(null);
	const [transferring, setTransferring] = useState(false);
	const [revokedIds, setRevokedIds] = useState<Set<string>>(new Set());

	const adminsQuery = useQuery({
		queryKey: ["admin", "users"],
		queryFn: () => api.admin.list(),
	});
	const invitesQuery = useQuery({
		queryKey: ["admin", "invites"],
		queryFn: () => api.admin.listInvites(),
	});

	const admins = adminsQuery.data?.items ?? [];
	const pendingInvites = (invitesQuery.data?.items ?? []).filter(
		(invite) =>
			!invite.acceptedAt &&
			!revokedIds.has(invite.id) &&
			!invite.revokedAt &&
			new Date(invite.expiresAt).getTime() > Date.now(),
	);

	function invalidate() {
		void queryClient.invalidateQueries({ queryKey: ["admin"] });
	}

	async function copy(value: string, label: string) {
		try {
			await navigator.clipboard.writeText(value);
			toast.success(`${label}已复制`);
		} catch {
			toast.error("复制失败，请手动复制");
		}
	}

	async function transferFounder() {
		if (!transferTarget) {
			return;
		}
		if (!transferPassword) {
			setTransferError("请输入当前密码");
			return;
		}
		if (!transferConfirm) {
			setTransferError("请确认已了解创始人身份将转移");
			return;
		}
		setTransferring(true);
		setTransferError(null);
		try {
			await api.admin.transferFounder({
				userId: transferTarget.id,
				password: transferPassword,
				confirm: true,
			});
			await refresh();
			toast.success("创始人身份已转移，请重新登录");
			setTransferTarget(null);
			setTransferPassword("");
			setTransferConfirm(false);
			invalidate();
			router.replace(href("/login"));
		} catch (error) {
			setTransferError(errorMessage(error));
		} finally {
			setTransferring(false);
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<h1>成员管理</h1>
				<Button
					className={styles.desktopOnly}
					onPress={() => setInviteOpen(true)}
					size="sm"
				>
					<MailPlus className="size-4" />
					邀请管理员
				</Button>
			</header>

			<div className={styles.mobileNotice}>
				成员管理属于高风险设置，请在桌面端完成操作。
			</div>

			<div className={styles.tableWrap}>
				<table className={styles.table}>
					<thead>
						<tr>
							<th>管理员</th>
							<th>角色</th>
							<th>邮箱状态</th>
							<th>加入时间</th>
							<th aria-label="操作" />
						</tr>
					</thead>
					<tbody>
						{adminsQuery.isLoading ? (
							<tr>
								<td colSpan={5}>
									<Skeleton className="h-10 rounded-lg" />
								</td>
							</tr>
						) : (
							admins.map((admin) => (
								<tr key={admin.id}>
									<td>
										<div className={styles.person}>
											<Avatar size="sm">
												<Avatar.Fallback>
													{initialsOf(admin.name || admin.username)}
												</Avatar.Fallback>
											</Avatar>
											<div className={styles.personInfo}>
												<strong>
													{admin.name || admin.username}
													{admin.id === user?.id ? (
														<span className={styles.selfTag}>你</span>
													) : null}
												</strong>
												<span className={styles.personMeta}>
													{admin.username} · {admin.email}
												</span>
											</div>
										</div>
									</td>
									<td className={styles.roleCell}>
										<Chip
											color={admin.role === "founder" ? "accent" : "default"}
											size="sm"
											variant="soft"
										>
											{admin.role === "founder" ? (
												<span className={styles.roleChip}>
													<ShieldCheck className="size-3 shrink-0" />
													创始人
												</span>
											) : (
												"管理员"
											)}
										</Chip>
									</td>
									<td>
										<span
											className={
												admin.emailVerified
													? styles.verified
													: styles.unverified
											}
										>
											{admin.emailVerified ? "已验证" : "未验证"}
										</span>
									</td>
									<td className={styles.muted}>
										{formatDateTime(admin.createdAt)}
									</td>
									<td className={styles.desktopOnly}>
										{admin.id !== user?.id ? (
											<div className={styles.rowActions}>
												<Tooltip>
													<Tooltip.Trigger>
														<Button
															isIconOnly
															aria-label="转移创始人身份"
															isDisabled={admin.role === "founder"}
															onPress={() => {
																setTransferTarget(admin);
																setTransferPassword("");
																setTransferConfirm(false);
																setTransferError(null);
															}}
															size="sm"
															variant="ghost"
														>
															<UserRoundCog className="size-4" />
														</Button>
													</Tooltip.Trigger>
													<Tooltip.Content>转移创始人身份</Tooltip.Content>
												</Tooltip>
												<Tooltip>
													<Tooltip.Trigger>
														<Button
															isIconOnly
															aria-label="删除管理员"
															isDisabled={admin.role === "founder"}
															onPress={() => setDeleteTarget(admin)}
															size="sm"
															variant="ghost"
														>
															<Trash2 className="text-danger size-4" />
														</Button>
													</Tooltip.Trigger>
													<Tooltip.Content>删除管理员</Tooltip.Content>
												</Tooltip>
											</div>
										) : null}
									</td>
								</tr>
							))
						)}
					</tbody>
				</table>
			</div>

			<div className={styles.sectionHeader}>
				<h2>待处理邀请</h2>
				<span>{pendingInvites.length} 个</span>
			</div>
			{pendingInvites.length === 0 ? (
				<p className={styles.emptyRow}>没有待处理的邀请。</p>
			) : (
				<div className={styles.inviteList}>
					{pendingInvites.map((invite) => (
						<div className={styles.inviteRow} key={invite.id}>
							<div className={styles.inviteInfo}>
								<strong>{invite.email}</strong>
								<span>
									创建于 {formatDateTime(invite.createdAt)} ·{" "}
									{formatRelativeTime(invite.expiresAt)}过期
								</span>
							</div>
							<Button
								className={styles.desktopOnly}
								isDisabled={Boolean(invite.acceptedAt)}
								onPress={() => setRevokeInvite(invite)}
								size="sm"
								variant="danger-soft"
							>
								撤销邀请
							</Button>
						</div>
					))}
				</div>
			)}

			<InviteDialog
				onCreated={(result) => {
					setInviteResult(result);
					invalidate();
				}}
				onOpenChange={setInviteOpen}
				open={inviteOpen}
			/>

			<Modal.Backdrop
				isOpen={Boolean(inviteResult)}
				onOpenChange={(open) => {
					if (!open) {
						setInviteResult(null);
					}
				}}
			>
				<Modal.Container>
					<Modal.Dialog className="sm:max-w-[480px]">
						<Modal.CloseTrigger />
						<Modal.Header>
							<Modal.Heading>
								{inviteResult?.mode === "temporary_password"
									? "邀请已创建"
									: "邀请已发送"}
							</Modal.Heading>
							<p className="text-muted text-sm">
								{inviteResult?.mode === "temporary_password"
									? "SMTP 不可用，已生成一次性临时密码。新管理员首次登录必须修改密码。"
									: inviteResult
										? `已向 ${inviteResult.email} 发送 6 位数字邀请验证码，24 小时内有效。`
										: ""}
							</p>
						</Modal.Header>
						<Modal.Body className="flex flex-col gap-3">
							{inviteResult?.mode === "temporary_password" ? (
								<div className={styles.tokenCard}>
									<span>临时密码</span>
									<div className={styles.tokenValue}>
										{inviteResult.temporaryPassword}
									</div>
									<Button
										onPress={() => {
											void copy(inviteResult.temporaryPassword, "密码");
										}}
										size="sm"
										variant="secondary"
									>
										<Copy className="size-4" />
										复制
									</Button>
								</div>
							) : inviteResult ? (
								<div className={styles.tokenCard}>
									<span>激活入口地址</span>
									<div className={styles.tokenValue}>
										{typeof window === "undefined"
											? "/invite"
											: `${window.location.origin}/invite`}
									</div>
									<Button
										onPress={() => {
											const entryUrl =
												typeof window === "undefined"
													? "/invite"
													: `${window.location.origin}/invite`;
											void copy(entryUrl, "激活地址");
										}}
										size="sm"
										variant="secondary"
									>
										<Copy className="size-4" />
										复制
									</Button>
								</div>
							) : null}
						</Modal.Body>
						<Modal.Footer>
							<Button slot="close">完成</Button>
						</Modal.Footer>
					</Modal.Dialog>
				</Modal.Container>
			</Modal.Backdrop>

			<Modal.Backdrop
				isOpen={Boolean(transferTarget)}
				onOpenChange={(open) => {
					if (!open) {
						setTransferTarget(null);
					}
				}}
			>
				<Modal.Container>
					<Modal.Dialog className="sm:max-w-[480px]">
						<Modal.CloseTrigger />
						<Modal.Header>
							<Modal.Heading>转移创始人身份</Modal.Heading>
							<p className="text-muted text-sm">
								转移后你会立即变为普通管理员，且无法再查看成员管理、SMTP
								与审计。目标管理员：
								{transferTarget?.name || transferTarget?.username}。
							</p>
						</Modal.Header>
						<Modal.Body className="flex flex-col gap-3">
							{transferError ? (
								<Alert status="danger">
									<Alert.Indicator />
									<Alert.Content>
										<Alert.Description>{transferError}</Alert.Description>
									</Alert.Content>
								</Alert>
							) : null}
							<TextField
								isRequired
								name="transferPassword"
								type="password"
								value={transferPassword}
								onChange={setTransferPassword}
							>
								<Label>当前密码</Label>
								<Input
									autoComplete="current-password"
									fullWidth
									placeholder="再次验证你的密码"
								/>
							</TextField>
							<Switch
								isSelected={transferConfirm}
								onChange={setTransferConfirm}
							>
								<Switch.Content>
									<Switch.Control>
										<Switch.Thumb />
									</Switch.Control>
									我确认转移唯一的创始人身份
								</Switch.Content>
							</Switch>
						</Modal.Body>
						<Modal.Footer>
							<Button slot="close" variant="secondary">
								取消
							</Button>
							<Button
								isPending={transferring}
								onPress={() => void transferFounder()}
								variant="danger"
							>
								{transferring ? "正在转移…" : "确认转移"}
							</Button>
						</Modal.Footer>
					</Modal.Dialog>
				</Modal.Container>
			</Modal.Backdrop>

			<ConfirmDialog
				danger
				description="删除管理员会撤销其全部会话与 WebDAV 凭据，但保留其历史文件记录。"
				onConfirm={async () => {
					if (!deleteTarget) {
						return;
					}
					await api.admin.delete({ userId: deleteTarget.id });
					toast.success("管理员已删除");
					setDeleteTarget(null);
					invalidate();
				}}
				onOpenChange={(open) => {
					if (!open) {
						setDeleteTarget(null);
					}
				}}
				open={Boolean(deleteTarget)}
				title="删除管理员"
				confirmLabel="删除管理员"
			/>

			<ConfirmDialog
				danger
				description="撤销后该邀请验证码或临时密码将无法使用。"
				onConfirm={async () => {
					if (!revokeInvite) {
						return;
					}
					await api.admin.revokeInvite({ inviteId: revokeInvite.id });
					toast.success("邀请已撤销");
					setRevokedIds((previous) => new Set(previous).add(revokeInvite.id));
					setRevokeInvite(null);
					invalidate();
				}}
				onOpenChange={(open) => {
					if (!open) {
						setRevokeInvite(null);
					}
				}}
				open={Boolean(revokeInvite)}
				title="撤销邀请"
				confirmLabel="撤销"
			/>
		</section>
	);
}
