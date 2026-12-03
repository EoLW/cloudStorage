"use client";

import { Alert, Button, Chip, Modal, Skeleton, Tooltip } from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, Trash2, Waypoints } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { DriveEmpty } from "@/components/drive/drive-empty";
import { TextInputDialog } from "@/components/drive/text-input-dialog";
import { api, errorMessage, serverBaseUrl } from "@/lib/api";
import type { WebdavCredential } from "@/lib/api-types";
import { formatDateTime, formatRelativeTime } from "@/lib/format";

import styles from "./settings.module.css";

export function WebdavView() {
	const queryClient = useQueryClient();
	const [createOpen, setCreateOpen] = useState(false);
	const [revokeTarget, setRevokeTarget] = useState<WebdavCredential | null>(
		null,
	);
	const [created, setCreated] = useState<{
		name: string;
		username: string;
		password: string;
	} | null>(null);

	const credentialsQuery = useQuery({
		queryKey: ["webdav", "credentials"],
		queryFn: () => api.webdav.listCredentials(),
	});

	const items = credentialsQuery.data?.items ?? [];
	const endpoint = `${serverBaseUrl}/webdav`;

	async function copy(value: string, label: string) {
		try {
			await navigator.clipboard.writeText(value);
			toast.success(`${label}已复制`);
		} catch {
			toast.error("复制失败，请手动复制");
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<div>
					<h1>WebDAV 凭据</h1>
					<p>为 WebDAV 客户端生成独立凭据，可随时撤销，不复用后台密码。</p>
				</div>
				<Button onPress={() => setCreateOpen(true)} size="sm">
					<Plus className="size-4" />
					新建凭据
				</Button>
			</header>

			<Alert status="accent">
				<Alert.Indicator />
				<Alert.Content>
					<Alert.Title>挂载地址</Alert.Title>
					<Alert.Description>
						在 Finder、资源管理器或第三方客户端中使用以下地址。生产环境必须使用
						HTTPS。
						<span className={styles.endpoint}>
							{endpoint}
							<Button
								isIconOnly
								aria-label="复制地址"
								onPress={() => void copy(endpoint, "地址")}
								size="sm"
								variant="ghost"
							>
								<Copy className="size-3.5" />
							</Button>
						</span>
					</Alert.Description>
				</Alert.Content>
			</Alert>

			<div className={styles.panel}>
				<div className={styles.panelHeader}>
					<h2>已生成的凭据</h2>
					<p>凭据只保存哈希。撤销后，当前挂载会立即无法继续读取。</p>
				</div>
				{credentialsQuery.isLoading ? (
					<div className={styles.list} aria-busy="true">
						<Skeleton className="h-14 rounded-xl" />
						<Skeleton className="h-14 rounded-xl" />
					</div>
				) : credentialsQuery.isError ? (
					<Alert status="danger">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>无法加载凭据</Alert.Title>
							<Alert.Description>
								{errorMessage(credentialsQuery.error)}
							</Alert.Description>
						</Alert.Content>
					</Alert>
				) : items.length === 0 ? (
					<DriveEmpty
						description="新建凭据后，用户名为 WebDAV 登录名，密码只显示一次。"
						icon={<Waypoints className="size-7" />}
						title="还没有 WebDAV 凭据"
					/>
				) : (
					<div className={styles.list}>
						{items.map((credential) => (
							<div className={styles.row} key={credential.id}>
								<div className={styles.rowInfo}>
									<strong>
										{credential.name}
										{credential.revokedAt ? (
											<Chip className="ms-2" size="sm" variant="soft">
												已撤销
											</Chip>
										) : null}
									</strong>
									<span>
										用户名 {credential.username} · 最后使用{" "}
										{formatRelativeTime(credential.lastUsedAt)} · 创建于{" "}
										{formatDateTime(credential.createdAt)}
									</span>
								</div>
								<div className={styles.rowActions}>
									<Tooltip>
										<Tooltip.Trigger>
											<Button
												isIconOnly
												aria-label="复制用户名"
												onPress={() => void copy(credential.username, "用户名")}
												size="sm"
												variant="ghost"
											>
												<KeyRound className="size-4" />
											</Button>
										</Tooltip.Trigger>
										<Tooltip.Content>复制用户名</Tooltip.Content>
									</Tooltip>
									<Tooltip>
										<Tooltip.Trigger>
											<Button
												isIconOnly
												aria-label="撤销凭据"
												isDisabled={Boolean(credential.revokedAt)}
												onPress={() => setRevokeTarget(credential)}
												size="sm"
												variant="ghost"
											>
												<Trash2 className="text-danger size-4" />
											</Button>
										</Tooltip.Trigger>
										<Tooltip.Content>撤销</Tooltip.Content>
									</Tooltip>
								</div>
							</div>
						))}
					</div>
				)}
			</div>

			<TextInputDialog
				description="凭据名称仅用于自己区分，例如「MacBook Finder」。"
				label="凭据名称"
				onOpenChange={setCreateOpen}
				onSubmit={async (value) => {
					const result = await api.webdav.createCredential({ name: value });
					setCreated({
						name: result.credential.name,
						username: result.credential.username,
						password: result.password,
					});
					await queryClient.invalidateQueries({
						queryKey: ["webdav", "credentials"],
					});
				}}
				open={createOpen}
				title="新建 WebDAV 凭据"
				confirmLabel="生成凭据"
			/>

			<Modal.Backdrop
				isOpen={Boolean(created)}
				onOpenChange={(open) => {
					if (!open) {
						setCreated(null);
					}
				}}
			>
				<Modal.Container>
					<Modal.Dialog className="sm:max-w-[460px]">
						<Modal.CloseTrigger />
						<Modal.Header>
							<Modal.Heading>WebDAV 凭据已生成</Modal.Heading>
							<p className="text-muted text-sm">密码只显示一次，请立即保存。</p>
						</Modal.Header>
						<Modal.Body className="flex flex-col gap-3">
							<div className={styles.tokenCard}>
								<span>用户名</span>
								<div className={styles.tokenValue}>{created?.username}</div>
								<Button
									onPress={() =>
										created && void copy(created.username, "用户名")
									}
									size="sm"
									variant="secondary"
								>
									<Copy className="size-4" />
									复制用户名
								</Button>
								<span>密码</span>
								<div className={styles.tokenValue}>{created?.password}</div>
								<Button
									onPress={() => created && void copy(created.password, "密码")}
									size="sm"
									variant="secondary"
								>
									<Copy className="size-4" />
									复制密码
								</Button>
							</div>
							<p className={styles.hint}>
								关闭后无法再次查看该密码，只能撤销并重新生成。
							</p>
						</Modal.Body>
						<Modal.Footer>
							<Button slot="close">我已保存</Button>
						</Modal.Footer>
					</Modal.Dialog>
				</Modal.Container>
			</Modal.Backdrop>

			<ConfirmDialog
				danger
				description="撤销后，使用该凭据的客户端将无法继续访问。可以重新生成新的凭据。"
				onConfirm={async () => {
					if (!revokeTarget) {
						return;
					}
					await api.webdav.revokeCredential({ id: revokeTarget.id });
					toast.success("凭据已撤销");
					setRevokeTarget(null);
					await queryClient.invalidateQueries({
						queryKey: ["webdav", "credentials"],
					});
				}}
				onOpenChange={(open) => {
					if (!open) {
						setRevokeTarget(null);
					}
				}}
				open={Boolean(revokeTarget)}
				title="撤销 WebDAV 凭据"
				confirmLabel="撤销"
			/>
		</section>
	);
}
