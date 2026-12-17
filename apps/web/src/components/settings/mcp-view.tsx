"use client";

import { Alert, Button, Chip, Skeleton } from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plug, Plus } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { DriveEmpty } from "@/components/drive/drive-empty";
import { useMcpEndpoint } from "@/components/runtime-config-provider";
import { useSession } from "@/components/session-provider";
import { api } from "@/lib/api";
import type { McpCredential } from "@/lib/api-types";
import { formatDateTime } from "@/lib/format";
import { CreateMcpDialog } from "./create-mcp-dialog";
import { CopyButton, clientConfig } from "./mcp-config";
import styles from "./settings.module.css";

type StatusBadge = {
	label: string;
	color: "success" | "warning" | "danger" | "default";
};

const statuses: Record<McpCredential["status"], StatusBadge> = {
	active: { label: "正常", color: "success" },
	trashed: { label: "文件夹在回收站", color: "warning" },
	invalid: { label: "原文件夹已失效", color: "danger" },
	expired: { label: "已过期", color: "default" },
	revoked: { label: "已撤销", color: "default" },
};

const unknownStatus: StatusBadge = { label: "状态未知", color: "warning" };

export function McpView() {
	const { user } = useSession();
	return user ? <CredentialSettings key={user.id} userId={user.id} /> : null;
}

function CredentialSettings({ userId }: { userId: string }) {
	const [creating, setCreating] = useState(false);
	const [target, setTarget] = useState<McpCredential | null>(null);
	const queryClient = useQueryClient();
	const queryKey = ["mcp", "credentials", userId];
	const refresh = () => queryClient.invalidateQueries({ queryKey });
	const credentials = useQuery({
		queryKey,
		meta: { inlineError: true },
		queryFn: () => api.mcp.listCredentials(),
	});
	const endpoint = useMcpEndpoint();
	const example = clientConfig(endpoint);
	return (
		<section className={styles.page}>
			<header
				className={`${styles.header} flex items-center justify-between gap-2`}
			>
				<h1>MCP 接入</h1>
				<Button size="sm" onPress={() => setCreating(true)}>
					<Plus className="size-4" />
					新建凭据
				</Button>
			</header>
			{creating ? (
				<CreateMcpDialog
					endpoint={endpoint}
					onClose={() => setCreating(false)}
					onCreated={refresh}
				/>
			) : null}
			<div className={styles.panel}>
				<div className={styles.panelHeader}>
					<h2>接入地址</h2>
					<p>生产环境必须使用 HTTPS。</p>
				</div>
				<div className={styles.endpoint}>
					<code className="flex-1">{endpoint}</code>
					<CopyButton value={endpoint}>复制地址</CopyButton>
				</div>
				<div className="relative">
					<details>
						<summary className="cursor-pointer py-2 pe-32 text-sm">
							Cursor 配置示例
						</summary>
						<pre className={styles.code}>{example}</pre>
					</details>
					<div className="absolute end-0 top-0">
						<CopyButton value={example}>复制配置示例</CopyButton>
					</div>
				</div>
			</div>
			<div className={styles.panel}>
				<div className={styles.panelHeader}>
					<h2>我的 MCP 凭据</h2>
				</div>
				{credentials.isPending ? (
					<Skeleton aria-busy="true" className="h-16 rounded-xl" />
				) : credentials.isError ? (
					<Alert status="danger">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>无法加载凭据</Alert.Title>
							<Alert.Description>刷新页面重试，或重新登录。</Alert.Description>
						</Alert.Content>
					</Alert>
				) : credentials.data.items.length === 0 ? (
					<DriveEmpty
						icon={<Plug className="size-6" />}
						title="还没有 MCP 凭据"
						description="为每个客户端单独创建凭据。"
					/>
				) : (
					<ul className={styles.list}>
						{credentials.data.items.map((item) => (
							<li key={item.id} className={styles.row}>
								<CredentialInfo item={item} />
								<Button
									aria-label={`撤销凭据 ${item.name}`}
									variant="ghost"
									size="sm"
									className="text-danger shrink-0"
									isDisabled={item.status === "revoked"}
									onPress={() => setTarget(item)}
								>
									撤销
								</Button>
							</li>
						))}
					</ul>
				)}
			</div>
			{target && (
				<ConfirmDialog
					open
					danger
					title="撤销 MCP 凭据"
					description={`撤销「${target.name}」后，使用此凭据的客户端会立即失去访问权限。`}
					confirmLabel="撤销"
					onOpenChange={(open) => {
						if (!open) setTarget(null);
					}}
					onConfirm={async () => {
						try {
							await api.mcp.revokeCredential({ id: target.id });
						} catch {
							throw new Error("未能确认撤销结果，刷新凭据列表后重试。");
						}
						toast.success("凭据已撤销");
						await refresh();
					}}
				/>
			)}
		</section>
	);
}

function CredentialInfo({ item }: { item: McpCredential }) {
	const { label, color } = Object.hasOwn(statuses, item.status)
		? statuses[item.status]
		: unknownStatus;
	return (
		<div className="min-w-0 space-y-1 text-sm wrap-anywhere">
			<div className="flex flex-wrap items-center gap-2">
				<strong>{item.name}</strong>
				<Chip size="sm" variant="soft">
					{item.permission === "read" ? "只读" : "读写"}
				</Chip>
				<Chip size="sm" color={color} variant="soft">
					{label}
				</Chip>
			</div>
			<p>
				<code>{item.tokenPrefix}…</code> ·{" "}
				{item.scopedToRoot ? (item.rootNodeName ?? "原文件夹") : "全文件空间"}
			</p>
			<p className={styles.hint}>
				最后使用 {item.lastUsedAt ? formatDateTime(item.lastUsedAt) : "—"} ·
				创建于 {formatDateTime(item.createdAt)} ·{" "}
				{item.expiresAt
					? `到期于 ${formatDateTime(item.expiresAt)}`
					: "永不过期"}
			</p>
		</div>
	);
}
