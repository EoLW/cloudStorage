"use client";

import {
	Alert,
	Button,
	Input,
	Label,
	Modal,
	Skeleton,
	TextField,
} from "@heroui/react";
import { useQuery } from "@tanstack/react-query";
import { Download, Filter, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { api, errorMessage } from "@/lib/api";
import type { AuditLogInfo } from "@/lib/api-types";
import { formatDateTime } from "@/lib/format";

import styles from "./admin.module.css";

const PAGE_SIZE = 50;

export function AuditView() {
	const [actorId, setActorId] = useState("");
	const [action, setAction] = useState("");
	const [resourceType, setResourceType] = useState("");
	const [from, setFrom] = useState("");
	const [to, setTo] = useState("");
	const [cursorStack, setCursorStack] = useState<(string | undefined)[]>([
		undefined,
	]);
	const [pageIndex, setPageIndex] = useState(0);
	const [detail, setDetail] = useState<AuditLogInfo | null>(null);
	const [exporting, setExporting] = useState(false);
	const [retentionDays, setRetentionDays] = useState("180");
	const [savingRetention, setSavingRetention] = useState(false);

	const cursor = cursorStack[pageIndex];

	const adminsQuery = useQuery({
		queryKey: ["admin", "users"],
		queryFn: () => api.admin.list(),
		retry: false,
	});
	const actionsQuery = useQuery({
		queryKey: ["audit", "actions"],
		queryFn: () => api.audit.actions(),
		retry: false,
	});
	const settingsQuery = useQuery({
		queryKey: ["settings"],
		queryFn: () => api.settings.get(),
		retry: false,
	});

	useEffect(() => {
		if (settingsQuery.data?.auditRetentionDays) {
			setRetentionDays(String(settingsQuery.data.auditRetentionDays));
		}
	}, [settingsQuery.data?.auditRetentionDays]);

	const filters = useMemo(
		() => ({
			actorId: actorId || undefined,
			action: action || undefined,
			resourceType: resourceType.trim() || undefined,
			from: from ? new Date(`${from}T00:00:00`).toISOString() : undefined,
			to: to ? new Date(`${to}T23:59:59`).toISOString() : undefined,
		}),
		[action, actorId, from, resourceType, to],
	);

	const auditQuery = useQuery({
		queryKey: ["audit", "list", filters, cursor],
		queryFn: () => api.audit.list({ ...filters, limit: PAGE_SIZE, cursor }),
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: 筛选条件变化时需要重置游标与页码，依赖被有意用作触发器
	useEffect(() => {
		setCursorStack([undefined]);
		setPageIndex(0);
	}, [actorId, action, resourceType, from, to]);

	const items = auditQuery.data?.items ?? [];
	const total = auditQuery.data?.total ?? 0;

	async function exportCsv() {
		setExporting(true);
		try {
			const result = await api.audit.exportCsv(filters);
			const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8" });
			const url = URL.createObjectURL(blob);
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = `audit-${new Date().toISOString().slice(0, 10)}.csv`;
			anchor.click();
			URL.revokeObjectURL(url);
			toast.success("已导出 CSV");
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			setExporting(false);
		}
	}

	async function saveRetention() {
		const days = Math.max(1, Math.min(3650, Number(retentionDays) || 180));
		setSavingRetention(true);
		try {
			await api.settings.updateAuditRetention({ days });
			toast.success(`审计日志保留周期已设为 ${days} 天`);
			setRetentionDays(String(days));
			await settingsQuery.refetch();
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			setSavingRetention(false);
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<h1>审计日志</h1>
				<div className="flex gap-2">
					<Button
						onPress={() => void auditQuery.refetch()}
						size="sm"
						variant="secondary"
					>
						<RefreshCw className="size-4" />
						刷新
					</Button>
					<Button
						isPending={exporting}
						onPress={() => void exportCsv()}
						size="sm"
					>
						<Download className="size-4" />
						{exporting ? "正在导出…" : "导出 CSV"}
					</Button>
				</div>
			</header>

			<div className={styles.retention}>
				<div>
					<strong>保留周期</strong>
					<span>过期记录由后台任务自动清理，默认 180 天。</span>
				</div>
				<TextField
					aria-label="审计保留天数"
					className="w-28"
					name="auditRetention"
					type="number"
					value={retentionDays}
					onChange={setRetentionDays}
				>
					<Label>天数</Label>
					<Input fullWidth min={1} max={3650} type="number" />
				</TextField>
				<Button
					isPending={savingRetention}
					onPress={() => void saveRetention()}
					size="sm"
					variant="secondary"
				>
					保存
				</Button>
			</div>

			<div className={styles.filters}>
				<label className={styles.filterField}>
					管理员
					<select
						className={styles.nativeSelect}
						onChange={(event) => setActorId(event.target.value)}
						value={actorId}
					>
						<option value="">全部管理员</option>
						{(adminsQuery.data?.items ?? []).map((admin) => (
							<option key={admin.id} value={admin.id}>
								{admin.name || admin.username}
							</option>
						))}
					</select>
				</label>
				<label className={styles.filterField}>
					动作
					<select
						className={styles.nativeSelect}
						onChange={(event) => setAction(event.target.value)}
						value={action}
					>
						<option value="">全部动作</option>
						{(actionsQuery.data?.items ?? []).map((value) => (
							<option key={value} value={value}>
								{value}
							</option>
						))}
					</select>
				</label>
				<label className={styles.filterField}>
					资源类型
					<input
						className={styles.nativeInput}
						onChange={(event) => setResourceType(event.target.value)}
						placeholder="如 file、share"
						value={resourceType}
					/>
				</label>
				<label className={styles.filterField}>
					开始日期
					<input
						className={styles.nativeInput}
						onChange={(event) => setFrom(event.target.value)}
						type="date"
						value={from}
					/>
				</label>
				<label className={styles.filterField}>
					结束日期
					<input
						className={styles.nativeInput}
						onChange={(event) => setTo(event.target.value)}
						type="date"
						value={to}
					/>
				</label>
				<Button
					onPress={() => {
						setActorId("");
						setAction("");
						setResourceType("");
						setFrom("");
						setTo("");
					}}
					size="sm"
					variant="ghost"
				>
					<Filter className="size-4" />
					清除筛选
				</Button>
			</div>

			{auditQuery.isError ? (
				<Alert status="danger">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>无法加载审计日志</Alert.Title>
						<Alert.Description>
							{errorMessage(auditQuery.error)}
						</Alert.Description>
					</Alert.Content>
				</Alert>
			) : auditQuery.isLoading ? (
				<div className={styles.panel} aria-busy="true">
					<Skeleton className="h-10 rounded-lg" />
					<Skeleton className="h-10 rounded-lg" />
					<Skeleton className="h-10 rounded-lg" />
				</div>
			) : items.length === 0 ? (
				<p className={styles.emptyRow}>没有符合条件的审计记录。</p>
			) : (
				<div className={styles.tableWrap}>
					<table className={styles.table}>
						<thead>
							<tr>
								<th>时间</th>
								<th>管理员</th>
								<th>动作</th>
								<th>资源</th>
								<th>IP</th>
								<th>详情</th>
							</tr>
						</thead>
						<tbody>
							{items.map((log) => (
								<tr
									className="cursor-pointer"
									key={log.id}
									onClick={() => setDetail(log)}
								>
									<td className={styles.muted}>
										{formatDateTime(log.createdAt)}
									</td>
									<td>{log.actorName || "—"}</td>
									<td>
										<code className={styles.actionTag}>{log.action}</code>
									</td>
									<td className={styles.mono}>
										{log.resourceType || "—"}
										{log.resourceId ? ` · ${log.resourceId.slice(0, 8)}…` : ""}
									</td>
									<td className={styles.mono}>{log.ip || "—"}</td>
									<td className={styles.metadata}>
										{log.metadata ? JSON.stringify(log.metadata) : "—"}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}

			<div className={styles.pagination}>
				<span>
					第 {pageIndex + 1} 页 · 共 {total} 条记录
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
						isDisabled={!auditQuery.data?.nextCursor}
						onPress={() => {
							const nextCursor = auditQuery.data?.nextCursor;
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

			<Modal.Backdrop
				isOpen={Boolean(detail)}
				onOpenChange={(open) => {
					if (!open) {
						setDetail(null);
					}
				}}
			>
				<Modal.Container>
					<Modal.Dialog className="sm:max-w-[560px]">
						<Modal.CloseTrigger />
						<Modal.Header>
							<Modal.Heading>审计详情</Modal.Heading>
							<p className="text-muted text-sm">
								{detail
									? `${formatDateTime(detail.createdAt)} · ${detail.actorName || "系统"}`
									: ""}
							</p>
						</Modal.Header>
						<Modal.Body className="flex flex-col gap-3 text-sm">
							{detail ? (
								<>
									<div className={styles.mono}>动作：{detail.action}</div>
									<div className={styles.mono}>
										资源：{detail.resourceType || "—"} {detail.resourceId || ""}
									</div>
									<div className={styles.mono}>IP：{detail.ip || "—"}</div>
									<pre className="bg-surface-secondary max-h-72 overflow-auto rounded-lg p-3 text-xs">
										{JSON.stringify(detail.metadata ?? {}, null, 2)}
									</pre>
								</>
							) : null}
						</Modal.Body>
						<Modal.Footer>
							<Button slot="close">关闭</Button>
						</Modal.Footer>
					</Modal.Dialog>
				</Modal.Container>
			</Modal.Backdrop>
		</section>
	);
}
