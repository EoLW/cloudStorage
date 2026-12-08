"use client";

import { Alert, Button, Chip, Modal, Skeleton, Tooltip } from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, KeyRound, Plus, Trash2, Waypoints } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { DriveEmpty } from "@/components/drive/drive-empty";
import { TextInputDialog } from "@/components/drive/text-input-dialog";
import { useApiBaseUrl } from "@/components/runtime-config-provider";
import { api, errorMessage } from "@/lib/api";
import type { WebdavCredential } from "@/lib/api-types";
import { formatDateTime, formatRelativeTime } from "@/lib/format";

import styles from "./settings.module.css";

/**
 * 资源管理器的 WebDAV 入口使用 UNC 形式：http 为 \\host@port\path，https 为 \\host@SSL@port\path。
 */
function windowsUncPath(url: URL | null): string | null {
	if (!url) {
		return null;
	}
	const segments = url.pathname.split("/").filter(Boolean);
	const path = segments.length ? `\\${segments.join("\\")}` : "";
	const isHttps = url.protocol === "https:";
	const customPort = Boolean(url.port) && url.port !== (isHttps ? "443" : "80");
	// 资源管理器用 @SSL 标记 https，端口以 @ 分隔附在主机名后。
	const authority = isHttps
		? `${url.hostname}@SSL${customPort ? `@${url.port}` : ""}`
		: `${url.hostname}${customPort ? `@${url.port}` : ""}`;
	return `\\\\${authority}${path}`;
}

const WINDOWS_SETUP_COMMAND = String.raw`sc config WebClient start= demand
net start WebClient
reg add "HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters" /v BasicAuthLevel /t REG_DWORD /d 2 /f
reg add "HKLM\SYSTEM\CurrentControlSet\Services\WebClient\Parameters" /v FileSizeLimitInBytes /t REG_DWORD /d 4294967295 /f`;

// 仅用于本机 HTTP 调试的提示，用户关闭后不再打扰；换版本号可让提示重新出现。
const WINDOWS_HELP_DISMISSED_KEY = "cloudstorage:webdav-windows-help:v1";

function isWindowsClient() {
	return (
		typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent)
	);
}

function isWindowsHelpDismissed() {
	try {
		return localStorage.getItem(WINDOWS_HELP_DISMISSED_KEY) === "1";
	} catch {
		return false;
	}
}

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

	const apiBaseUrl = useApiBaseUrl();
	const items = credentialsQuery.data?.items ?? [];
	const endpoint = `${apiBaseUrl}/webdav`;
	const endpointUrl = useMemo(() => {
		try {
			return new URL(endpoint);
		} catch {
			return null;
		}
	}, [endpoint]);
	const uncPath = windowsUncPath(endpointUrl);
	const isPlainHttp = endpointUrl?.protocol === "http:";
	const [showWindowsHelp, setShowWindowsHelp] = useState(false);
	const [showWindowsSteps, setShowWindowsSteps] = useState(false);
	const [windowsClient, setWindowsClient] = useState(false);

	useEffect(() => {
		// 服务端渲染没有 navigator，挂载后再判断，避免水合不一致。
		setWindowsClient(isWindowsClient());
	}, []);

	useEffect(() => {
		// 生产环境走 HTTPS，不需要这条本机调试提示；仅在 Windows 客户端访问 HTTP 且未关闭时出现。
		if (!isPlainHttp || !windowsClient || isWindowsHelpDismissed()) {
			return;
		}
		setShowWindowsHelp(true);
	}, [isPlainHttp, windowsClient]);

	function dismissWindowsHelp() {
		try {
			localStorage.setItem(WINDOWS_HELP_DISMISSED_KEY, "1");
		} catch {
			// 隐私模式等场景下写入失败，本次隐藏即可。
		}
		setShowWindowsHelp(false);
	}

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
					<Alert.Description>生产环境请使用 HTTPS 地址。</Alert.Description>
					<div className={styles.endpoints}>
						<span className={styles.endpointLabel}>通用</span>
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
						{windowsClient && uncPath ? (
							<>
								<span className={styles.endpointLabel}>资源管理器</span>
								<span className={styles.endpoint}>
									{uncPath}
									<Button
										isIconOnly
										aria-label="复制资源管理器地址"
										onPress={() => void copy(uncPath, "资源管理器地址")}
										size="sm"
										variant="ghost"
									>
										<Copy className="size-3.5" />
									</Button>
								</span>
							</>
						) : null}
					</div>
				</Alert.Content>
			</Alert>

			{showWindowsHelp ? (
				<Alert status="warning">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>Windows 资源管理器需要额外配置</Alert.Title>
						<Alert.Description>
							Windows 的 WebDAV 重定向器（WebClient
							服务）默认停止运行，且默认只允许在 HTTPS 下使用 Basic 认证。当前是
							HTTP 地址，资源管理器会提示「资源不存在」或反复要求输入密码。
						</Alert.Description>
						{showWindowsSteps ? (
							<>
								<Alert.Description>
									请以管理员身份运行以下命令，并重新挂载：
								</Alert.Description>
								<pre className={styles.code}>{WINDOWS_SETUP_COMMAND}</pre>
							</>
						) : null}
						<div className={styles.alertActions}>
							<Button
								onPress={() => setShowWindowsSteps((value) => !value)}
								size="sm"
								variant="secondary"
							>
								{showWindowsSteps ? "收起命令" : "查看命令"}
							</Button>
							{showWindowsSteps ? (
								<Button
									onPress={() => void copy(WINDOWS_SETUP_COMMAND, "命令")}
									size="sm"
									variant="ghost"
								>
									<Copy className="size-4" />
									复制命令
								</Button>
							) : null}
							<Button onPress={dismissWindowsHelp} size="sm" variant="ghost">
								不再提示
							</Button>
						</div>
					</Alert.Content>
				</Alert>
			) : null}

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
