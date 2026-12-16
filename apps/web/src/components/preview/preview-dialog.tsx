"use client";

import { Alert, Button, Modal, Skeleton, Spinner } from "@heroui/react";
import { Download, FileWarning, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { FileKindIcon } from "@/components/drive/file-icon";
import {
	contentUrl,
	downloadUrl,
	shareContentUrl,
	shareDownloadUrl,
} from "@/lib/api";
import type { AiChatCitation, AiChunkLocator, FileNode } from "@/lib/api-types";
import { type FileKind, getFileKind, isTextLike } from "@/lib/file-kinds";

import styles from "./preview-dialog.module.css";

type PreviewSource = { kind: "admin" } | { kind: "share"; token: string };

type LoadState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; text?: string; html?: string; rows?: string[][] }
	| { status: "error"; message: string };

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_OFFICE_BYTES = 25 * 1024 * 1024;

function kindLabel(kind: FileKind) {
	switch (kind) {
		case "image":
			return "图片";
		case "pdf":
			return "PDF 文档";
		case "video":
			return "视频";
		case "audio":
			return "音频";
		case "markdown":
			return "Markdown";
		case "code":
			return "代码文本";
		case "text":
			return "文本";
		case "docx":
			return "Word 文档";
		case "xlsx":
			return "表格";
		default:
			return "文件";
	}
}

export function PreviewDialog({
	node,
	open,
	onOpenChange,
	source = { kind: "admin" },
	citation = null,
	locator = null,
}: {
	node: FileNode | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	source?: PreviewSource;
	citation?: AiChatCitation | null;
	locator?: AiChunkLocator | null;
}) {
	const [state, setState] = useState<LoadState>({ status: "idle" });
	const [imageError, setImageError] = useState(false);
	const activeLocator = locator ?? citation?.locator ?? null;

	const kind = node ? getFileKind(node) : "other";
	const contentSrc = useMemo(() => {
		if (!node) {
			return "";
		}
		return source.kind === "share"
			? shareContentUrl(source.token, node.id)
			: contentUrl(node.id);
	}, [node, source]);
	const downloadSrc = useMemo(() => {
		if (!node) {
			return "";
		}
		return source.kind === "share"
			? shareDownloadUrl(source.token, node.id)
			: downloadUrl(node.id);
	}, [node, source]);

	useEffect(() => {
		setImageError(false);
		if (!open || !node) {
			setState({ status: "idle" });
			return;
		}
		if (!isTextLike(node) && kind !== "docx" && kind !== "xlsx") {
			setState({ status: "idle" });
			return;
		}
		if (kind === "docx" || kind === "xlsx") {
			if (node.size > MAX_OFFICE_BYTES) {
				setState({
					status: "error",
					message: "文件超过在线预览大小限制，请下载后查看。",
				});
				return;
			}
		}
		if (
			(kind === "text" || kind === "code" || kind === "markdown") &&
			node.size > MAX_TEXT_BYTES
		) {
			setState({
				status: "error",
				message: "文件超过在线预览大小限制，请下载后查看。",
			});
			return;
		}

		const controller = new AbortController();
		setState({ status: "loading" });

		async function load() {
			try {
				const response = await fetch(contentSrc, {
					credentials: "include",
					signal: controller.signal,
				});
				if (!response.ok) {
					throw new Error(`无法读取文件内容（${response.status}）`);
				}
				const buffer = await response.arrayBuffer();
				if (kind === "markdown" || kind === "text" || kind === "code") {
					const text = new TextDecoder("utf-8", { fatal: false }).decode(
						buffer,
					);
					setState({ status: "ready", text });
					return;
				}
				if (kind === "docx") {
					const mammoth = await import("mammoth");
					const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
					setState({ status: "ready", html: result.value });
					return;
				}
				if (kind === "xlsx") {
					const XLSX = await import("xlsx");
					const workbook = XLSX.read(buffer, { type: "array" });
					const sheetName = workbook.SheetNames[0];
					const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
					const rows = sheet
						? (XLSX.utils.sheet_to_json(sheet, {
								header: 1,
								blankrows: false,
							}) as unknown[][])
						: [];
					const normalized = rows
						.slice(0, 200)
						.map((row) =>
							(row as unknown[])
								.slice(0, 30)
								.map((cell) => (cell == null ? "" : String(cell))),
						);
					setState({ status: "ready", rows: normalized });
				}
			} catch (error) {
				if (controller.signal.aborted) {
					return;
				}
				setState({
					status: "error",
					message: error instanceof Error ? error.message : "解析文件失败",
				});
			}
		}

		void load();
		return () => controller.abort();
	}, [contentSrc, kind, node, open]);

	const title = node?.name ?? "预览";

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container size="cover">
				<Modal.Dialog
					className={styles.dialog}
					data-citation-index={citation?.index}
					data-locator-kind={activeLocator?.kind}
				>
					<header className={styles.header}>
						<div className={styles.title}>
							{node ? <FileKindIcon className="size-5" node={node} /> : null}
							<div>
								<strong title={title}>{title}</strong>
								<span>{node ? kindLabel(kind) : ""}</span>
							</div>
						</div>
						<div className={styles.actions}>
							{node ? (
								<Button
									onPress={() => {
										const anchor = document.createElement("a");
										anchor.href = downloadSrc;
										anchor.rel = "noopener";
										anchor.click();
									}}
									size="sm"
									variant="secondary"
								>
									<Download className="size-4" />
									下载
								</Button>
							) : null}
							<Button
								isIconOnly
								aria-label="关闭预览"
								onPress={() => onOpenChange(false)}
								size="sm"
								variant="ghost"
							>
								<X className="size-4" />
							</Button>
						</div>
					</header>

					<div className={styles.body}>
						{!node ? null : kind === "image" ? (
							imageError ? (
								<div className={styles.fallback}>
									<div className={styles.fallbackIcon}>
										<FileWarning className="size-7" />
									</div>
									<div>
										<strong>图片加载失败</strong>
										<p>可以下载后使用本地应用查看。</p>
									</div>
									<Button
										onPress={() => {
											const anchor = document.createElement("a");
											anchor.href = downloadSrc;
											anchor.rel = "noopener";
											anchor.click();
										}}
										variant="secondary"
									>
										<Download className="size-4" />
										下载文件
									</Button>
								</div>
							) : (
								<div className={styles.mediaWrap}>
									{/* biome-ignore lint/performance/noImgElement: 预览图来自跨源且依赖会话 Cookie 的数据面接口，next/image 优化器无法携带凭据获取 */}
									<img
										alt={node.name}
										className={styles.image}
										onError={() => setImageError(true)}
										src={contentSrc}
									/>
								</div>
							)
						) : kind === "pdf" ? (
							<iframe
								className={styles.frame}
								src={contentSrc}
								title={node.name}
							/>
						) : kind === "video" ? (
							<video
								className={styles.video}
								controls
								playsInline
								preload="metadata"
								src={contentSrc}
							>
								<track kind="captions" />
								浏览器无法播放该视频，请下载后查看。
							</video>
						) : kind === "audio" ? (
							<div className={styles.audioWrap}>
								<FileKindIcon className="size-12" node={node} />
								<audio
									className={styles.audio}
									controls
									preload="metadata"
									src={contentSrc}
								>
									<track kind="captions" />
									浏览器无法播放该音频，请下载后查看。
								</audio>
							</div>
						) : kind === "markdown" ? (
							<PreviewAsync state={state}>
								{(data) => <MarkdownBody text={data.text ?? ""} />}
							</PreviewAsync>
						) : kind === "text" || kind === "code" ? (
							<PreviewAsync state={state}>
								{(data) => (
									<pre className={styles.code}>
										<code>{data.text ?? ""}</code>
									</pre>
								)}
							</PreviewAsync>
						) : kind === "docx" ? (
							<PreviewAsync state={state}>
								{(data) => (
									<iframe
										className={styles.frame}
										sandbox=""
										srcDoc={wrapDocxHtml(data.html ?? "")}
										title={`${node.name} 内容`}
									/>
								)}
							</PreviewAsync>
						) : kind === "xlsx" ? (
							<PreviewAsync state={state}>
								{(data) => (
									<div className={styles.sheetWrap}>
										<table className={styles.sheet}>
											<tbody>
												{(data.rows ?? []).map((row, rowIndex) => (
													<tr key={rowIndex}>
														{row.map((cell, cellIndex) => (
															<td key={cellIndex}>{cell}</td>
														))}
													</tr>
												))}
											</tbody>
										</table>
									</div>
								)}
							</PreviewAsync>
						) : (
							<div className={styles.fallback}>
								<div className={styles.fallbackIcon}>
									<FileWarning className="size-7" />
								</div>
								<div>
									<strong>该格式暂不支持在线预览</strong>
									<p>可以下载后使用本地应用打开。</p>
								</div>
								<Button
									onPress={() => {
										const anchor = document.createElement("a");
										anchor.href = downloadSrc;
										anchor.rel = "noopener";
										anchor.click();
									}}
									variant="secondary"
								>
									<Download className="size-4" />
									下载文件
								</Button>
							</div>
						)}
					</div>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}

function PreviewAsync({
	state,
	children,
}: {
	state: LoadState;
	children: (data: Extract<LoadState, { status: "ready" }>) => React.ReactNode;
}) {
	if (state.status === "loading") {
		return (
			<div className={styles.loading}>
				<Spinner />
				<span>正在解析文件…</span>
				<Skeleton className="mt-4 h-2 w-48 rounded-full" />
			</div>
		);
	}
	if (state.status === "error") {
		return (
			<div className={styles.loading}>
				<Alert status="danger">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>无法预览</Alert.Title>
						<Alert.Description>{state.message}</Alert.Description>
					</Alert.Content>
				</Alert>
			</div>
		);
	}
	if (state.status !== "ready") {
		return null;
	}
	return <>{children(state)}</>;
}

function MarkdownBody({ text }: { text: string }) {
	const [mod, setMod] = useState<null | {
		ReactMarkdown: typeof import("react-markdown").default;
		remarkGfm: typeof import("remark-gfm").default;
		rehypeSanitize: typeof import("rehype-sanitize").default;
	}>(null);

	useEffect(() => {
		let active = true;
		void Promise.all([
			import("react-markdown"),
			import("remark-gfm"),
			import("rehype-sanitize"),
		]).then(([markdown, gfm, sanitize]) => {
			if (active) {
				setMod({
					ReactMarkdown: markdown.default,
					remarkGfm: gfm.default,
					rehypeSanitize: sanitize.default,
				});
			}
		});
		return () => {
			active = false;
		};
	}, []);

	if (!mod) {
		return (
			<div className={styles.loading}>
				<Spinner />
				<span>正在加载 Markdown 渲染器…</span>
			</div>
		);
	}

	const { ReactMarkdown, remarkGfm, rehypeSanitize } = mod;
	return (
		<article className={styles.markdown}>
			<ReactMarkdown
				rehypePlugins={[rehypeSanitize]}
				remarkPlugins={[remarkGfm]}
			>
				{text}
			</ReactMarkdown>
		</article>
	);
}

function wrapDocxHtml(html: string) {
	return `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font-family:system-ui,-apple-system,"Noto Sans SC",sans-serif;color:#2b2823;background:#fff;margin:0;padding:32px;line-height:1.75;font-size:15px}
    img{max-width:100%;height:auto}
    table{border-collapse:collapse;width:100%}
    td,th{border:1px solid #ddd;padding:6px 10px}
    h1,h2,h3{line-height:1.3}
  </style></head><body>${html}</body></html>`;
}
