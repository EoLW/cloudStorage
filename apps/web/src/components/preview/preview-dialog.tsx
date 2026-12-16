"use client";

import { Alert, Button, Modal, Skeleton, Spinner } from "@heroui/react";
import { Download, FileText, FileWarning, MapPin, X } from "lucide-react";
import {
	createElement,
	type ReactNode,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";

import { FileKindIcon } from "@/components/drive/file-icon";
import { formatCitationLocator } from "@/lib/ai-chat-citations";
import {
	contentUrl,
	downloadUrl,
	shareContentUrl,
	shareDownloadUrl,
} from "@/lib/api";
import type { AiChatCitation, AiChunkLocator, FileNode } from "@/lib/api-types";
import { type FileKind, getFileKind, isTextLike } from "@/lib/file-kinds";
import { formatBytes } from "@/lib/format";
import {
	buildPdfPreviewTarget,
	buildTextPreviewLines,
	createMarkdownSanitizeSchema,
	MAX_OFFICE_PREVIEW_BYTES,
	rehypeMarkdownHeadingAnchors,
	resolveMarkdownCitationTarget,
	resolveTextPreviewMode,
	type SanitizedDocxNode,
	sanitizeDocxHtml,
} from "@/lib/preview-citation";

import styles from "./preview-dialog.module.css";

type PreviewSource = { kind: "admin" } | { kind: "share"; token: string };

type LoadState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready"; text?: string; html?: string; rows?: string[][] }
	| { status: "oversized-citation" }
	| { status: "error"; message: string };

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

function triggerDownload(href: string) {
	const anchor = document.createElement("a");
	anchor.href = href;
	anchor.rel = "noopener";
	anchor.click();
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
	const [bannerDismissed, setBannerDismissed] = useState(false);
	const activeLocator = locator ?? citation?.locator ?? null;

	const kind = node ? getFileKind(node) : "other";
	const textPreviewMode = useMemo(
		() =>
			node ? resolveTextPreviewMode(node.size, kind, activeLocator) : "full",
		[activeLocator, kind, node],
	);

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

	const pdfTarget = useMemo(() => {
		if (!node || kind !== "pdf") {
			return null;
		}
		return buildPdfPreviewTarget(contentSrc, node.id, activeLocator);
	}, [activeLocator, contentSrc, kind, node]);

	// 每次切换文件、定位目标或重新打开预览时恢复顶部命中摘录条
	const citationResetKey = `${open ? "1" : "0"}:${node?.id ?? ""}:${citation?.chunkId ?? ""}:${activeLocator ? JSON.stringify(activeLocator) : ""}`;
	useEffect(() => {
		void citationResetKey;
		setBannerDismissed(false);
	}, [citationResetKey]);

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
			if (node.size > MAX_OFFICE_PREVIEW_BYTES) {
				setState({
					status: "error",
					message: "文件超过在线预览大小限制，请下载后查看。",
				});
				return;
			}
		}
		if (kind === "text" || kind === "code" || kind === "markdown") {
			if (textPreviewMode === "oversized-citation") {
				setState({ status: "oversized-citation" });
				return;
			}
			if (textPreviewMode === "oversized-error") {
				setState({
					status: "error",
					message: "文件超过在线预览大小限制，请下载后查看。",
				});
				return;
			}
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
	}, [contentSrc, kind, node, open, textPreviewMode]);

	const title = node?.name ?? "预览";
	const showCitationBanner =
		Boolean(node) &&
		Boolean(activeLocator) &&
		!bannerDismissed &&
		state.status !== "oversized-citation";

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
									onPress={() => triggerDownload(downloadSrc)}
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

					{showCitationBanner && activeLocator ? (
						<section
							aria-label="引用命中摘录"
							className={styles.citationBanner}
							data-testid="preview-citation-banner"
						>
							<div className={styles.citationBannerMain}>
								<div className={styles.citationBannerMeta}>
									<MapPin className="size-3.5 shrink-0" />
									{citation?.index ? (
										<span className={styles.citationBadge}>
											[{citation.index}]
										</span>
									) : null}
									<span className={styles.citationLocation}>
										{formatCitationLocator(activeLocator)}
									</span>
								</div>
								{activeLocator.excerpt.trim() ? (
									<p className={styles.citationExcerpt}>
										{activeLocator.excerpt.trim()}
									</p>
								) : null}
							</div>
							<Button
								isIconOnly
								aria-label="关闭摘录条"
								onPress={() => setBannerDismissed(true)}
								size="sm"
								variant="ghost"
							>
								<X className="size-3.5" />
							</Button>
						</section>
					) : null}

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
										onPress={() => triggerDownload(downloadSrc)}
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
								key={pdfTarget?.frameKey ?? contentSrc}
								className={styles.frame}
								data-target-page={pdfTarget?.page ?? undefined}
								src={pdfTarget?.src ?? contentSrc}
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
							<PreviewAsync
								downloadSrc={downloadSrc}
								locator={activeLocator}
								node={node}
								state={state}
							>
								{(data) => (
									<MarkdownBody
										locator={activeLocator}
										text={data.text ?? ""}
									/>
								)}
							</PreviewAsync>
						) : kind === "text" || kind === "code" ? (
							<PreviewAsync
								downloadSrc={downloadSrc}
								locator={activeLocator}
								node={node}
								state={state}
							>
								{(data) => (
									<CodeTextBody
										locator={activeLocator}
										text={data.text ?? ""}
									/>
								)}
							</PreviewAsync>
						) : kind === "docx" ? (
							<PreviewAsync
								downloadSrc={downloadSrc}
								locator={activeLocator}
								node={node}
								state={state}
							>
								{(data) => (
									<DocxBody html={data.html ?? ""} locator={activeLocator} />
								)}
							</PreviewAsync>
						) : kind === "xlsx" ? (
							<PreviewAsync
								downloadSrc={downloadSrc}
								locator={activeLocator}
								node={node}
								state={state}
							>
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
									onPress={() => triggerDownload(downloadSrc)}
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
	node,
	locator,
	downloadSrc,
	children,
}: {
	state: LoadState;
	node: FileNode;
	locator: AiChunkLocator | null;
	downloadSrc: string;
	children: (data: Extract<LoadState, { status: "ready" }>) => ReactNode;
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
	if (state.status === "oversized-citation" && locator) {
		return (
			<div
				className={styles.oversizedCardWrap}
				data-testid="oversized-citation-fallback"
			>
				<div className={styles.oversizedCard}>
					<div className={styles.oversizedCardHeader}>
						<div className={styles.oversizedCardIcon}>
							<FileText className="size-5" />
						</div>
						<div>
							<strong>文件超过 2 MB 在线全文预览上限</strong>
							<p>
								当前文件体积 {formatBytes(node.size)}，已完成文档索引。
								以下为命中位置与原文摘录，完整内容请下载查看。
							</p>
						</div>
					</div>
					<div className={styles.oversizedExcerptBox}>
						<div className={styles.oversizedExcerptMeta}>
							<MapPin className="size-3.5 shrink-0" />
							<span>{formatCitationLocator(locator)}</span>
						</div>
						<blockquote className={styles.oversizedExcerptText}>
							{locator.excerpt.trim() || "（无可用摘录）"}
						</blockquote>
					</div>
					<div className={styles.oversizedActions}>
						<Button
							onPress={() => triggerDownload(downloadSrc)}
							variant="secondary"
						>
							<Download className="size-4" />
							下载完整文件
						</Button>
					</div>
				</div>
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

function MarkdownBody({
	text,
	locator,
}: {
	text: string;
	locator: AiChunkLocator | null;
}) {
	const articleRef = useRef<HTMLElement | null>(null);
	const [mod, setMod] = useState<null | {
		ReactMarkdown: typeof import("react-markdown").default;
		remarkGfm: typeof import("remark-gfm").default;
		rehypeSanitize: typeof import("rehype-sanitize").default;
		defaultSchema: typeof import("rehype-sanitize").defaultSchema;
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
					defaultSchema: sanitize.defaultSchema,
				});
			}
		});
		return () => {
			active = false;
		};
	}, []);

	const sanitizeSchema = useMemo(
		() => (mod ? createMarkdownSanitizeSchema(mod.defaultSchema) : null),
		[mod],
	);

	const citationTarget = useMemo(
		() => resolveMarkdownCitationTarget(text, locator),
		[locator, text],
	);

	useEffect(() => {
		const container = articleRef.current;
		if (!mod || !container) {
			return;
		}
		for (const prev of container.querySelectorAll<HTMLElement>(
			'[data-citation-active="true"]',
		)) {
			prev.removeAttribute("data-citation-active");
		}
		const targetId = citationTarget.targetId;
		if (!targetId) {
			return;
		}
		const headings = container.querySelectorAll<HTMLElement>(
			"h1, h2, h3, h4, h5, h6",
		);
		for (const heading of headings) {
			if (heading.id === targetId) {
				heading.setAttribute("data-citation-active", "true");
				heading.scrollIntoView({ behavior: "smooth", block: "center" });
				break;
			}
		}
	}, [citationTarget.targetId, mod]);

	if (!mod || !sanitizeSchema) {
		return (
			<div className={styles.loading}>
				<Spinner />
				<span>正在加载 Markdown 渲染器…</span>
			</div>
		);
	}

	const { ReactMarkdown, remarkGfm, rehypeSanitize } = mod;
	return (
		<article className={styles.markdown} ref={articleRef}>
			<ReactMarkdown
				rehypePlugins={[
					rehypeMarkdownHeadingAnchors,
					[rehypeSanitize, sanitizeSchema],
				]}
				remarkPlugins={[remarkGfm]}
			>
				{text}
			</ReactMarkdown>
		</article>
	);
}

function CodeTextBody({
	text,
	locator,
}: {
	text: string;
	locator: AiChunkLocator | null;
}) {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const { lines, firstMatchLine } = useMemo(
		() => buildTextPreviewLines(text, locator),
		[locator, text],
	);

	useEffect(() => {
		if (firstMatchLine === null) {
			return;
		}
		const target = containerRef.current?.querySelector<HTMLElement>(
			'[data-citation-first="true"]',
		);
		target?.scrollIntoView({ behavior: "smooth", block: "center" });
	}, [firstMatchLine]);

	return (
		<div
			className={styles.codeLines}
			data-testid="code-preview-content"
			ref={containerRef}
		>
			{lines.map((line) => (
				<div
					key={line.lineNumber}
					className={
						line.highlighted
							? `${styles.codeLine} ${styles.codeLineHit}`
							: styles.codeLine
					}
					data-citation-first={line.isFirstMatch ? "true" : undefined}
					data-citation-hit={line.highlighted ? "true" : undefined}
					data-line-number={line.lineNumber}
				>
					<span aria-hidden="true" className={styles.lineNumber}>
						{line.lineNumber}
					</span>
					<span className={styles.lineText}>{line.text || "\u00a0"}</span>
				</div>
			))}
		</div>
	);
}

function renderSanitizedDocxNode(
	node: SanitizedDocxNode,
	key: string,
): ReactNode {
	if (node.type === "text") {
		return node.value;
	}

	const reactProps: Record<string, unknown> = { key };
	if (node.props.href) {
		reactProps.href = node.props.href;
	}
	if (node.props.target) {
		reactProps.target = node.props.target;
	}
	if (node.props.rel) {
		reactProps.rel = node.props.rel;
	}
	if (node.props.src) {
		reactProps.src = node.props.src;
	}
	if (node.props.alt !== undefined) {
		reactProps.alt = node.props.alt;
	}
	if (node.props.colSpan !== undefined) {
		reactProps.colSpan = node.props.colSpan;
	}
	if (node.props.rowSpan !== undefined) {
		reactProps.rowSpan = node.props.rowSpan;
	}
	if (node.props.start !== undefined) {
		reactProps.start = node.props.start;
	}
	if (node.paragraphIndex !== undefined) {
		reactProps["data-paragraph-index"] = node.paragraphIndex;
	}
	if (node.highlighted) {
		reactProps["data-citation-hit"] = "true";
	}
	if (node.isFirstMatch) {
		reactProps["data-citation-first"] = "true";
	}

	if (node.tag === "br" || node.tag === "hr" || node.tag === "img") {
		return createElement(node.tag, reactProps);
	}

	return createElement(
		node.tag,
		reactProps,
		node.children.map((child, idx) =>
			renderSanitizedDocxNode(child, `${key}-${idx}`),
		),
	);
}

function DocxBody({
	html,
	locator,
}: {
	html: string;
	locator: AiChunkLocator | null;
}) {
	const containerRef = useRef<HTMLElement | null>(null);
	const sanitized = useMemo(
		() => sanitizeDocxHtml(html, locator),
		[html, locator],
	);

	useEffect(() => {
		if (sanitized.firstMatchParagraph === null) {
			return;
		}
		const target = containerRef.current?.querySelector<HTMLElement>(
			'[data-citation-first="true"]',
		);
		target?.scrollIntoView({ behavior: "smooth", block: "center" });
	}, [sanitized.firstMatchParagraph]);

	return (
		<article
			className={styles.docx}
			data-testid="docx-preview-content"
			ref={containerRef}
		>
			{sanitized.nodes.map((node, idx) =>
				renderSanitizedDocxNode(node, `docx-${idx}`),
			)}
		</article>
	);
}
