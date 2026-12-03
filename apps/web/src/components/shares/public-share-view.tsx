"use client";

import {
	Alert,
	Breadcrumbs,
	Button,
	Chip,
	Skeleton,
	Spinner,
	Tooltip,
} from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	ArrowLeft,
	Cloud,
	Download,
	Folder,
	LockKeyhole,
	ShieldCheck,
} from "lucide-react";
import dynamic from "next/dynamic";
import type { FormEvent } from "react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { FileGlyph } from "@/components/drive/file-icon";
import { api, errorMessage, shareDownloadUrl, shareZipUrl } from "@/lib/api";
import type { FileNode } from "@/lib/api-types";
import { formatBytes, formatDateTime } from "@/lib/format";

import styles from "./public-share.module.css";

const PreviewDialog = dynamic(
	() =>
		import("@/components/preview/preview-dialog").then(
			(module) => module.PreviewDialog,
		),
	{ ssr: false },
);

export function PublicShareView({ token }: { token: string }) {
	const queryClient = useQueryClient();
	const [parentId, setParentId] = useState<string | null>(null);
	const [password, setPassword] = useState("");
	const [unlocking, setUnlocking] = useState(false);
	const [unlockError, setUnlockError] = useState<string | null>(null);
	const [previewNode, setPreviewNode] = useState<FileNode | null>(null);

	const infoQuery = useQuery({
		queryKey: ["public-share", token, "info"],
		queryFn: () => api.publicShares.info({ token }),
		retry: false,
	});

	const info = infoQuery.data;
	const needsUnlock = Boolean(info?.requiresPassword && !info.unlocked);
	const expired = Boolean(info?.expired);

	const listingQuery = useQuery({
		queryKey: ["public-share", token, "list", parentId],
		queryFn: () => api.publicShares.list({ token, parentId }),
		enabled: Boolean(info) && !needsUnlock && !expired,
		retry: false,
	});

	const listing = listingQuery.data;
	const root = listing?.root;
	const breadcrumb = listing?.breadcrumb ?? [];

	const isFileShare = info?.nodeType === "file";
	const isFolderShare = info?.nodeType === "folder";

	const fileNode: FileNode | null = useMemo(() => {
		if (!info || !isFileShare) {
			return root ?? null;
		}
		if (info.nodeId) {
			return {
				id: info.nodeId,
				parentId: null,
				name: info.displayName,
				type: "file",
				size: info.size ?? 0,
				mimeType: info.mimeType ?? null,
				extension: info.extension ?? null,
				checksum: null,
				createdAt: info.updatedAt ?? new Date().toISOString(),
				updatedAt: info.updatedAt ?? new Date().toISOString(),
				createdByName: null,
				updatedByName: null,
				isFavorite: false,
			};
		}
		return root ?? null;
	}, [info, isFileShare, root]);

	async function handleUnlock(event: FormEvent) {
		event.preventDefault();
		setUnlockError(null);
		if (!password) {
			setUnlockError("请输入访问密码");
			return;
		}
		setUnlocking(true);
		try {
			await api.publicShares.unlock({ token, password });
			await queryClient.invalidateQueries({
				queryKey: ["public-share", token],
			});
			toast.success("已解锁分享");
			setPassword("");
		} catch (error) {
			setUnlockError(errorMessage(error));
		} finally {
			setUnlocking(false);
		}
	}

	function startDownload(node: FileNode) {
		const anchor = document.createElement("a");
		anchor.href = shareDownloadUrl(token, node.id);
		anchor.rel = "noopener";
		anchor.click();
	}

	if (infoQuery.isLoading) {
		return (
			<div className={styles.center}>
				<Spinner />
				<span>正在读取分享…</span>
			</div>
		);
	}

	if (infoQuery.isError || !info) {
		return (
			<div className={styles.center}>
				<div className={styles.stateCard}>
					<LockKeyhole className="text-muted size-8" />
					<h1>分享不可用</h1>
					<p>链接可能已被撤销、文件已删除，或地址不正确。</p>
				</div>
			</div>
		);
	}

	if (expired) {
		return (
			<div className={styles.center}>
				<div className={styles.stateCard}>
					<LockKeyhole className="text-warning size-8" />
					<h1>分享已过期</h1>
					<p>请联系分享者重新创建链接。</p>
					{info.expiresAt ? (
						<small>到期时间：{formatDateTime(info.expiresAt)}</small>
					) : null}
				</div>
			</div>
		);
	}

	if (needsUnlock) {
		return (
			<div className={styles.center}>
				<form className={styles.stateCard} onSubmit={handleUnlock}>
					<LockKeyhole className="text-accent size-8" />
					<h1>{info.displayName}</h1>
					<p>该分享受密码保护，请输入访问密码。</p>
					<div className={styles.passwordRow}>
						<input
							aria-label="访问密码"
							autoComplete="current-password"
							onChange={(event) => setPassword(event.target.value)}
							placeholder="访问密码"
							type="password"
							value={password}
						/>
						<Button isPending={unlocking} type="submit">
							{unlocking ? "解锁中…" : "解锁"}
						</Button>
					</div>
					{unlockError ? (
						<span className={styles.error}>{unlockError}</span>
					) : null}
					<small>解锁后在当前浏览器内 30 分钟内有效。</small>
				</form>
			</div>
		);
	}

	return (
		<div className={styles.page}>
			<header className={styles.topbar}>
				<div className={styles.brand}>
					<span className={styles.brandMark}>
						<Cloud className="size-4" />
					</span>
					<span>私人云盘 · 只读分享</span>
				</div>
				<div className={styles.badges}>
					{info.requiresPassword ? (
						<Chip size="sm" variant="soft">
							<ShieldCheck className="size-3" />
							密码保护
						</Chip>
					) : null}
					{info.expiresAt ? (
						<Chip size="sm" variant="soft">
							到期 {formatDateTime(info.expiresAt)}
						</Chip>
					) : (
						<Chip size="sm" variant="soft">
							永久有效
						</Chip>
					)}
				</div>
			</header>

			<main className={styles.main}>
				<div className={styles.titleRow}>
					<div>
						<h1>{info.displayName}</h1>
						<p>{isFileShare ? "共享文件" : "共享文件夹"}</p>
					</div>
					{isFolderShare && root ? (
						<Button
							onPress={() => {
								const anchor = document.createElement("a");
								anchor.href = shareZipUrl(token, root.id);
								anchor.rel = "noopener";
								anchor.click();
							}}
							variant="secondary"
						>
							<Download className="size-4" />
							全部下载 ZIP
						</Button>
					) : null}
				</div>

				{isFileShare ? (
					fileNode ? (
						<div className={styles.fileCard}>
							<FileGlyph node={fileNode} size="lg" thumbnail={false} />
							<div className={styles.fileInfo}>
								<strong>{fileNode.name}</strong>
								<span>
									{fileNode.size ? `${formatBytes(fileNode.size)} · ` : ""}
									更新于 {formatDateTime(fileNode.updatedAt)}
								</span>
							</div>
							<div className={styles.fileActions}>
								<Button
									onPress={() => setPreviewNode(fileNode)}
									variant="secondary"
								>
									预览
								</Button>
								<Button onPress={() => startDownload(fileNode)}>
									<Download className="size-4" />
									下载
								</Button>
							</div>
						</div>
					) : (
						<div className={styles.fileCard}>
							<FileGlyph
								node={{
									id: "share-file",
									name: info.displayName,
									type: "file",
									extension: null,
									mimeType: null,
								}}
								size="lg"
								thumbnail={false}
							/>
							<div className={styles.fileInfo}>
								<strong>{info.displayName}</strong>
								<span>
									该文件分享暂时无法在线预览或下载，请联系分享者重新创建链接。
								</span>
							</div>
						</div>
					)
				) : (
					<>
						<Breadcrumbs className={styles.breadcrumb}>
							<Breadcrumbs.Item onPress={() => setParentId(null)}>
								{info.displayName}
							</Breadcrumbs.Item>
							{breadcrumb.slice(1).map((crumb) => (
								<Breadcrumbs.Item
									key={crumb.id ?? crumb.name}
									onPress={() => setParentId(crumb.id)}
								>
									{crumb.name}
								</Breadcrumbs.Item>
							))}
						</Breadcrumbs>

						{parentId ? (
							<Button
								onPress={() =>
									setParentId(breadcrumb[breadcrumb.length - 2]?.id ?? null)
								}
								size="sm"
								variant="ghost"
							>
								<ArrowLeft className="size-4" />
								返回上一级
							</Button>
						) : null}

						{listingQuery.isLoading ? (
							<div className={styles.loadingList} aria-busy="true">
								<Skeleton className="h-11 rounded-lg" />
								<Skeleton className="h-11 rounded-lg" />
								<Skeleton className="h-11 rounded-lg" />
							</div>
						) : listingQuery.isError ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>无法读取分享内容</Alert.Title>
									<Alert.Description>
										{errorMessage(listingQuery.error)}
									</Alert.Description>
								</Alert.Content>
							</Alert>
						) : listing && listing.items.length > 0 ? (
							<div className={styles.tableWrap}>
								<table className={styles.table}>
									<thead>
										<tr>
											<th>名称</th>
											<th className={styles.numeric}>大小</th>
											<th>更新时间</th>
											<th aria-label="操作" />
										</tr>
									</thead>
									<tbody>
										{listing.items.map((node) => (
											<tr key={node.id}>
												<td>
													<button
														className={styles.nameButton}
														onClick={(event) => {
															event.stopPropagation();
															if (node.type === "folder") {
																setParentId(node.id);
															} else {
																setPreviewNode(node);
															}
														}}
														type="button"
													>
														<FileGlyph node={node} thumbnail={false} />
														<span>{node.name}</span>
														{node.type === "folder" ? (
															<Folder className="size-3.5 text-amber-500" />
														) : null}
													</button>
												</td>
												<td className={styles.numeric}>
													{node.type === "folder"
														? "—"
														: formatBytes(node.size)}
												</td>
												<td className={styles.muted}>
													{formatDateTime(node.updatedAt)}
												</td>
												<td className={styles.actions}>
													{node.type === "file" ? (
														<>
															<Tooltip>
																<Tooltip.Trigger>
																	<Button
																		isIconOnly
																		aria-label="下载"
																		onPress={() => startDownload(node)}
																		size="sm"
																		variant="ghost"
																	>
																		<Download className="size-4" />
																	</Button>
																</Tooltip.Trigger>
																<Tooltip.Content>下载</Tooltip.Content>
															</Tooltip>
														</>
													) : (
														<Button
															onPress={() => setParentId(node.id)}
															size="sm"
															variant="secondary"
														>
															打开
														</Button>
													)}
												</td>
											</tr>
										))}
									</tbody>
								</table>
							</div>
						) : (
							<div className={styles.emptyState}>
								<Folder className="size-7" />
								<strong>此文件夹为空</strong>
							</div>
						)}
					</>
				)}
			</main>

			<footer className={styles.footer}>
				<span>只读分享 · 内容实时更新</span>
				<span>请勿公开传播链接</span>
			</footer>

			<PreviewDialog
				node={previewNode}
				onOpenChange={(open) => {
					if (!open) {
						setPreviewNode(null);
					}
				}}
				open={Boolean(previewNode)}
				source={{ kind: "share", token }}
			/>
		</div>
	);
}
