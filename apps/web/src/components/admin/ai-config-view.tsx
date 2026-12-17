"use client";

import {
	Alert,
	Button,
	Chip,
	Input,
	Label,
	Skeleton,
	Switch,
	TextField,
} from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PlugZap, RefreshCw, RotateCcw, Save, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { invalidateAiConfigCaches } from "@/lib/ai-config-cache";
import { showIndexReceipt } from "@/lib/ai-index-feedback";
import { api, errorMessage } from "@/lib/api";

import styles from "./ai-config-view.module.css";

const LOCKED_EMBEDDING_DIMENSION = 1024;

type ProbeResultState = {
	ok: boolean;
	latencyMs: number;
	message: string;
	model?: string;
	detectedDim?: number;
	usage?: {
		promptTokens: number;
		completionTokens: number;
		totalTokens: number;
	};
};

function parseNumberInput(raw: string, fallback: number): number {
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : fallback;
}

export function AiConfigView() {
	const queryClient = useQueryClient();

	const [enabled, setEnabled] = useState(false);

	const [chatBaseUrl, setChatBaseUrl] = useState("");
	const [chatApiKey, setChatApiKey] = useState("");
	const [chatModel, setChatModel] = useState("");
	const [chatTimeoutMs, setChatTimeoutMs] = useState("30000");

	const [embeddingBaseUrl, setEmbeddingBaseUrl] = useState("");
	const [embeddingApiKey, setEmbeddingApiKey] = useState("");
	const [embeddingModel, setEmbeddingModel] = useState("");
	const [embeddingDimensions, setEmbeddingDimensions] = useState("1024");
	const [embeddingSendDimensions, setEmbeddingSendDimensions] = useState(true);
	const [embeddingTimeoutMs, setEmbeddingTimeoutMs] = useState("30000");

	const [topK, setTopK] = useState("8");
	const [minSimilarity, setMinSimilarity] = useState("0.25");
	const [maxFileSizeMb, setMaxFileSizeMb] = useState("20");

	const [saving, setSaving] = useState(false);
	const [saveError, setSaveError] = useState<string | null>(null);
	const [rebuildHint, setRebuildHint] = useState<string | null>(null);

	const [probingChat, setProbingChat] = useState(false);
	const [chatProbeResult, setChatProbeResult] =
		useState<ProbeResultState | null>(null);

	const [probingEmbedding, setProbingEmbedding] = useState(false);
	const [embeddingProbeResult, setEmbeddingProbeResult] =
		useState<ProbeResultState | null>(null);
	const [rebuildingMode, setRebuildingMode] = useState<
		"incremental" | "force" | null
	>(null);
	const [retryingNodeId, setRetryingNodeId] = useState<string | null>(null);

	const chatRevision = useRef(0);
	const embeddingRevision = useRef(0);
	function clearChatProbe() {
		chatRevision.current++;
		setChatProbeResult(null);
	}
	function clearEmbeddingProbe() {
		embeddingRevision.current++;
		setEmbeddingProbeResult(null);
	}
	const configQuery = useQuery({
		queryKey: ["ai", "config"],
		queryFn: () => api.ai.getConfig(),
	});

	const indexStatusQuery = useQuery({
		queryKey: ["ai", "index-status"],
		queryFn: () => api.ai.getIndexStatus(),
		refetchInterval: (query) => {
			const summary = query.state.data?.summary;
			return summary && (summary.pending > 0 || summary.indexing > 0)
				? 4000
				: false;
		},
	});

	useEffect(() => {
		const data = configQuery.data;
		if (!data) return;
		chatRevision.current++;
		embeddingRevision.current++;
		setChatProbeResult(null);
		setEmbeddingProbeResult(null);
		setEnabled(data.enabled);
		setChatBaseUrl(data.chat.baseUrl);
		setChatApiKey("");
		setChatModel(data.chat.model);
		setChatTimeoutMs(String(data.chat.timeoutMs));
		setEmbeddingBaseUrl(data.embedding.baseUrl);
		setEmbeddingApiKey("");
		setEmbeddingModel(data.embedding.model);
		setEmbeddingDimensions(String(data.embedding.dimensions));
		setEmbeddingSendDimensions(data.embedding.sendDimensions);
		setEmbeddingTimeoutMs(String(data.embedding.timeoutMs));
		setTopK(String(data.retrieval.topK));
		setMinSimilarity(String(data.retrieval.minSimilarity));
		setMaxFileSizeMb(String(data.retrieval.maxFileSizeMb));
	}, [configQuery.data]);

	const savedConfig = configQuery.data;
	if (configQuery.isError)
		return (
			<Alert status="danger">
				<Alert.Content>
					<Alert.Title>无法读取 AI 配置</Alert.Title>
					<Alert.Description>请重新加载配置后再编辑。</Alert.Description>
					<Button
						onPress={() => void configQuery.refetch()}
						isPending={configQuery.isFetching}
					>
						重新加载
					</Button>
				</Alert.Content>
			</Alert>
		);

	async function handleSave() {
		if (!savedConfig || columnDimMismatch) return;
		setSaveError(null);
		setRebuildHint(null);
		setSaving(true);
		try {
			const result = await api.ai.updateConfig({
				enabled,
				chat: {
					baseUrl: chatBaseUrl.trim(),
					apiKey: chatApiKey.trim() || undefined,
					model: chatModel.trim(),
					timeoutMs: Math.round(parseNumberInput(chatTimeoutMs, 30_000)),
				},
				embedding: {
					baseUrl: embeddingBaseUrl.trim(),
					apiKey: embeddingApiKey.trim() || undefined,
					model: embeddingModel.trim(),
					dimensions: Math.round(
						parseNumberInput(embeddingDimensions, LOCKED_EMBEDDING_DIMENSION),
					),
					sendDimensions: embeddingSendDimensions,
					timeoutMs: Math.round(parseNumberInput(embeddingTimeoutMs, 30_000)),
				},
				retrieval: {
					topK: Math.round(parseNumberInput(topK, 8)),
					minSimilarity: parseNumberInput(minSimilarity, 0.25),
					maxFileSizeMb: Math.round(parseNumberInput(maxFileSizeMb, 20)),
				},
			});
			setChatApiKey("");
			setEmbeddingApiKey("");
			if (result.needsRebuild || result.embeddingModelChanged) {
				setRebuildHint("向量化模型已变更，现有文档索引将不再参与检索。");
			}
			toast.success("AI 模型配置已保存");
			await invalidateAiConfigCaches(queryClient);
		} catch (error) {
			setSaveError(errorMessage(error));
		} finally {
			setSaving(false);
		}
	}

	async function handleProbeChat() {
		const revision = ++chatRevision.current;
		setProbingChat(true);
		setChatProbeResult(null);
		try {
			const result = await api.ai.probeConnection({
				target: "chat",
				override: {
					baseUrl: chatBaseUrl.trim(),
					apiKey: chatApiKey.trim() || undefined,
					model: chatModel.trim(),
					timeoutMs: Math.round(parseNumberInput(chatTimeoutMs, 30_000)),
				},
			});
			if (revision !== chatRevision.current) return;
			setChatProbeResult(result);
			if (result.ok) {
				toast.success("对话模型连通正常");
			}
		} catch (error) {
			if (revision !== chatRevision.current) return;
			setChatProbeResult({
				ok: false,
				latencyMs: 0,
				message: errorMessage(error),
			});
		} finally {
			setProbingChat(false);
		}
	}

	async function handleProbeEmbedding() {
		const revision = ++embeddingRevision.current;
		setProbingEmbedding(true);
		setEmbeddingProbeResult(null);
		try {
			const result = await api.ai.probeConnection({
				target: "embedding",
				override: {
					baseUrl: embeddingBaseUrl.trim(),
					apiKey: embeddingApiKey.trim() || undefined,
					model: embeddingModel.trim(),
					dimensions: Math.round(
						parseNumberInput(embeddingDimensions, LOCKED_EMBEDDING_DIMENSION),
					),
					sendDimensions: embeddingSendDimensions,
					timeoutMs: Math.round(parseNumberInput(embeddingTimeoutMs, 30_000)),
				},
			});
			if (revision !== embeddingRevision.current) return;
			setEmbeddingProbeResult(result);
			if (result.ok) {
				toast.success(
					result.detectedDim
						? `向量化模型连通正常（实测 ${result.detectedDim} 维）`
						: "向量化模型连通正常",
				);
			}
		} catch (error) {
			if (revision !== embeddingRevision.current) return;
			setEmbeddingProbeResult({
				ok: false,
				latencyMs: 0,
				message: errorMessage(error),
			});
		} finally {
			setProbingEmbedding(false);
		}
	}

	async function handleRebuild(force: boolean) {
		setRebuildingMode(force ? "force" : "incremental");
		try {
			const result = await api.ai.rebuildWorkspace({ force });
			const summary = [
				`新入队 ${result.queuedCount} 份`,
				`处理中 ${result.skippedInProgressCount} 份`,
				`已就绪 ${result.skippedAlreadyReadyCount} 份`,
			].join(" · ");
			if (result.failedCount > 0)
				toast.error(`${summary} · ${result.failedCount} 份提交失败，请重试`);
			else {
				setRebuildHint(null);
				toast.success(summary);
			}
			await queryClient.invalidateQueries({ queryKey: ["ai", "index-status"] });
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			setRebuildingMode(null);
		}
	}

	async function handleRetryNode(nodeId: string) {
		setRetryingNodeId(nodeId);
		try {
			const result = await api.ai.indexNode({ nodeId });
			showIndexReceipt(result);
			await queryClient.invalidateQueries({ queryKey: ["ai", "index-status"] });
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			setRetryingNodeId(null);
		}
	}

	const parsedEmbeddingDimensions = Math.round(
		parseNumberInput(embeddingDimensions, LOCKED_EMBEDDING_DIMENSION),
	);
	const columnDimMismatch =
		parsedEmbeddingDimensions !== LOCKED_EMBEDDING_DIMENSION;

	const detectedDimMismatch =
		embeddingProbeResult?.ok &&
		typeof embeddingProbeResult.detectedDim === "number" &&
		embeddingProbeResult.detectedDim !== parsedEmbeddingDimensions;

	const indexSummary = indexStatusQuery.data?.summary;
	const recentIssues = indexStatusQuery.data?.recentIssues ?? [];
	const showRebuildBanner = Boolean(rebuildHint || indexSummary?.needsRebuild);

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<h1>AI 模型</h1>
				<Chip
					color={savedConfig?.enabled ? "success" : "default"}
					size="sm"
					variant="soft"
				>
					<Sparkles className="size-3.5" />
					{savedConfig?.enabled ? "已启用" : "已停用"}
				</Chip>
			</header>

			{configQuery.isLoading ? (
				<div className={styles.panel}>
					<Skeleton className="h-48 rounded-xl" />
				</div>
			) : (
				<>
					{saveError ? (
						<Alert status="danger">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>无法保存 AI 配置</Alert.Title>
								<Alert.Description>{saveError}</Alert.Description>
							</Alert.Content>
						</Alert>
					) : null}

					{showRebuildBanner ? (
						<Alert status="warning">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>需要全空间重建索引</Alert.Title>
								<div className={styles.bannerRow}>
									<Alert.Description>
										{rebuildHint ??
											`当前存在 ${indexSummary?.staleModel ?? 0} 份旧模型索引，更换向量化模型后仅新模型索引参与检索。`}
									</Alert.Description>
									<Button
										isDisabled={!savedConfig?.enabled}
										isPending={rebuildingMode === "incremental"}
										onPress={() => void handleRebuild(false)}
										size="sm"
										variant="primary"
									>
										<RotateCcw className="size-3.5" />
										立即全空间重建
									</Button>
								</div>
							</Alert.Content>
						</Alert>
					) : null}

					<div className={styles.panel}>
						<div className={styles.panelHeader}>
							<h2>总开关与数据外发边界</h2>
							<Switch
								aria-label="启用 AI 文档问答与自动索引"
								isSelected={enabled}
								onChange={setEnabled}
							>
								<Switch.Content>
									<Switch.Control>
										<Switch.Thumb />
									</Switch.Control>
									启用 AI 文档问答与自动索引
								</Switch.Content>
							</Switch>
						</div>

						<Alert status="warning">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>开启即外发文档正文</Alert.Title>
								<Alert.Description>
									启用后，文件空间中符合格式与体积上限的新写入文档正文将被提取并发送至下方配置的模型接口用于向量化与问答；关闭开关后立即停止外发。
								</Alert.Description>
							</Alert.Content>
						</Alert>
					</div>

					<div className={styles.panel}>
						<div className={styles.panelHeader}>
							<h2>对话模型（OpenAI 兼容）</h2>
							{savedConfig?.chat.apiKeyConfigured ? (
								<Chip color="success" size="sm" variant="soft">
									已保存密钥
								</Chip>
							) : null}
						</div>

						<div className={styles.fieldGrid}>
							<TextField
								name="chatBaseUrl"
								value={chatBaseUrl}
								onChange={(value) => {
									clearChatProbe();
									setChatBaseUrl(value);
								}}
							>
								<Label>接口地址</Label>
								<Input
									fullWidth
									placeholder="https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1"
								/>
							</TextField>

							<TextField
								name="chatApiKey"
								type="password"
								value={chatApiKey}
								onChange={(value) => {
									clearChatProbe();
									setChatApiKey(value);
								}}
							>
								<Label>API 密钥</Label>
								<Input
									autoComplete="new-password"
									fullWidth
									placeholder={
										savedConfig?.chat.apiKeyConfigured
											? "已配置（留空保留原密钥）"
											: "sk-..."
									}
									type="password"
								/>
							</TextField>

							<TextField
								name="chatModel"
								value={chatModel}
								onChange={(value) => {
									clearChatProbe();
									setChatModel(value);
								}}
							>
								<Label>模型标识</Label>
								<Input fullWidth placeholder="deepseek-chat" />
							</TextField>

							<TextField
								name="chatTimeoutMs"
								type="number"
								value={chatTimeoutMs}
								onChange={(value) => {
									clearChatProbe();
									setChatTimeoutMs(value);
								}}
							>
								<Label>超时时间（ms）</Label>
								<Input fullWidth min={1000} max={300000} type="number" />
							</TextField>
						</div>

						{chatProbeResult ? (
							<Alert status={chatProbeResult.ok ? "success" : "danger"}>
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>
										{chatProbeResult.ok
											? `对话连通正常（${chatProbeResult.latencyMs} ms）`
											: "对话连通测试失败"}
									</Alert.Title>
									<Alert.Description>
										{chatProbeResult.message}
										{chatProbeResult.usage
											? ` · Token 用量 ${chatProbeResult.usage.totalTokens}`
											: ""}
									</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}

						<div className={styles.probeRow}>
							<span className={styles.probeMeta}>
								使用当前表单参数实时测试，不自动保存配置
							</span>
							<Button
								isPending={probingChat}
								onPress={() => void handleProbeChat()}
								variant="tertiary"
							>
								<PlugZap className="size-4" />
								测试对话连接
							</Button>
						</div>
					</div>

					<div className={styles.panel}>
						<div className={styles.panelHeader}>
							<h2>向量化模型（OpenAI 兼容）</h2>
							{savedConfig?.embedding.apiKeyConfigured ? (
								<Chip color="success" size="sm" variant="soft">
									已保存密钥
								</Chip>
							) : null}
						</div>

						<div className={styles.fieldGrid}>
							<TextField
								name="embeddingBaseUrl"
								value={embeddingBaseUrl}
								onChange={(value) => {
									clearEmbeddingProbe();
									setEmbeddingBaseUrl(value);
								}}
							>
								<Label>接口地址</Label>
								<Input
									fullWidth
									placeholder="https://api.example.com/v1 或 http://127.0.0.1:11434/v1"
								/>
							</TextField>

							<TextField
								name="embeddingApiKey"
								type="password"
								value={embeddingApiKey}
								onChange={(value) => {
									clearEmbeddingProbe();
									setEmbeddingApiKey(value);
								}}
							>
								<Label>API 密钥</Label>
								<Input
									autoComplete="new-password"
									fullWidth
									placeholder={
										savedConfig?.embedding.apiKeyConfigured
											? "已配置（留空保留原密钥）"
											: "sk-..."
									}
									type="password"
								/>
							</TextField>

							<TextField
								name="embeddingModel"
								value={embeddingModel}
								onChange={(value) => {
									clearEmbeddingProbe();
									setEmbeddingModel(value);
								}}
							>
								<Label>模型标识</Label>
								<Input
									fullWidth
									placeholder="text-embedding-3-small / bge-m3"
								/>
							</TextField>

							<div className={styles.fieldGrid}>
								<TextField
									name="embeddingDimensions"
									type="number"
									value={embeddingDimensions}
									onChange={(value) => {
										clearEmbeddingProbe();
										setEmbeddingDimensions(value);
									}}
								>
									<Label>向量维度</Label>
									<Input fullWidth min={64} max={4096} type="number" />
								</TextField>

								<TextField
									name="embeddingTimeoutMs"
									type="number"
									value={embeddingTimeoutMs}
									onChange={(value) => {
										clearEmbeddingProbe();
										setEmbeddingTimeoutMs(value);
									}}
								>
									<Label>超时时间（ms）</Label>
									<Input fullWidth min={1000} max={300000} type="number" />
								</TextField>
							</div>
						</div>

						<div className="flex flex-wrap items-center justify-between gap-2">
							<Switch
								aria-label="请求体附带 dimensions 参数"
								isSelected={embeddingSendDimensions}
								onChange={(value) => {
									clearEmbeddingProbe();
									setEmbeddingSendDimensions(value);
								}}
							>
								<Switch.Content>
									<Switch.Control>
										<Switch.Thumb />
									</Switch.Control>
									请求体附带 dimensions 参数
								</Switch.Content>
							</Switch>
							<span className={styles.probeMeta}>
								BAAI/bge-m3 等原生固定维度模型请关闭
							</span>
						</div>

						{embeddingProbeResult ? (
							<Alert
								status={
									!embeddingProbeResult.ok
										? "danger"
										: detectedDimMismatch
											? "warning"
											: "success"
								}
							>
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>
										{embeddingProbeResult.ok
											? `向量化连通正常（${embeddingProbeResult.latencyMs} ms · 实测维度 ${embeddingProbeResult.detectedDim ?? "-"}）`
											: "向量化连通测试失败"}
									</Alert.Title>
									<Alert.Description>
										{embeddingProbeResult.message}
										{detectedDimMismatch && embeddingProbeResult.detectedDim
											? ` 当前填写维度为 ${embeddingDimensions}，与实测维度 ${embeddingProbeResult.detectedDim} 不一致。`
											: ""}
									</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}

						<div className={styles.probeRow}>
							<div className={styles.probeMeta}>
								<span>
									支持本机与内网地址，数据库向量列已锁定{" "}
									{LOCKED_EMBEDDING_DIMENSION} 维
								</span>
								{columnDimMismatch ? (
									<Chip color="warning" size="sm" variant="soft">
										当前维度（{parsedEmbeddingDimensions}
										）与列维度不一致，保存将被拦截
									</Chip>
								) : null}
								{detectedDimMismatch && embeddingProbeResult?.detectedDim ? (
									<Button
										onPress={() =>
											setEmbeddingDimensions(
												String(embeddingProbeResult.detectedDim),
											)
										}
										size="sm"
										variant="secondary"
									>
										采用实测维度（{embeddingProbeResult.detectedDim}）
									</Button>
								) : null}
							</div>
							<Button
								isPending={probingEmbedding}
								onPress={() => void handleProbeEmbedding()}
								variant="tertiary"
							>
								<PlugZap className="size-4" />
								测试向量连接
							</Button>
						</div>
					</div>

					<div className={styles.panel}>
						<div className={styles.panelHeader}>
							<h2>检索与索引参数</h2>
						</div>

						<div className={styles.tripleGrid}>
							<TextField
								name="topK"
								type="number"
								value={topK}
								onChange={setTopK}
							>
								<Label>召回上限（Top K）</Label>
								<Input fullWidth min={1} max={30} type="number" />
							</TextField>

							<TextField
								name="minSimilarity"
								type="number"
								value={minSimilarity}
								onChange={setMinSimilarity}
							>
								<Label>最低相似度阈值（0 - 1）</Label>
								<Input fullWidth min={0} max={1} step={0.05} type="number" />
							</TextField>

							<TextField
								name="maxFileSizeMb"
								type="number"
								value={maxFileSizeMb}
								onChange={setMaxFileSizeMb}
							>
								<Label>单文件大小上限（MB）</Label>
								<Input fullWidth min={1} max={100} type="number" />
							</TextField>
						</div>
					</div>

					<div className={styles.actionsBar}>
						<Button
							isDisabled={!savedConfig || columnDimMismatch}
							isPending={saving}
							onPress={() => void handleSave()}
						>
							<Save className="size-4" />
							保存设置
						</Button>
					</div>

					<div className={styles.panel}>
						<div className={styles.panelHeader}>
							<h2>文档索引状态</h2>
							<div className={styles.headerMeta}>
								{indexSummary ? (
									<Chip size="sm" variant="soft">
										可索引 {indexSummary.totalEligibleFiles} 份 · 分块{" "}
										{indexSummary.totalChunks}
									</Chip>
								) : null}
								<Button
									isPending={indexStatusQuery.isFetching}
									onPress={() => void indexStatusQuery.refetch()}
									size="sm"
									variant="tertiary"
								>
									<RefreshCw className="size-3.5" />
									刷新
								</Button>
							</div>
						</div>

						{indexStatusQuery.isLoading ? (
							<Skeleton className="h-24 rounded-xl" />
						) : indexSummary ? (
							<>
								<div className={styles.statusGrid}>
									<div className={styles.statusCard}>
										<span className={styles.statusLabel}>就绪</span>
										<span
											className={`${styles.statusValue} ${styles.statusReady}`}
										>
											{indexSummary.ready}
										</span>
									</div>
									<div className={styles.statusCard}>
										<span className={styles.statusLabel}>排队中</span>
										<span className={styles.statusValue}>
											{indexSummary.pending}
										</span>
									</div>
									<div className={styles.statusCard}>
										<span className={styles.statusLabel}>索引中</span>
										<span className={styles.statusValue}>
											{indexSummary.indexing}
										</span>
									</div>
									<div className={styles.statusCard}>
										<span className={styles.statusLabel}>失败</span>
										<span
											className={`${styles.statusValue} ${
												indexSummary.failed > 0 ? styles.statusFailed : ""
											}`}
										>
											{indexSummary.failed}
										</span>
									</div>
									<div className={styles.statusCard}>
										<span className={styles.statusLabel}>已跳过</span>
										<span
											className={`${styles.statusValue} ${
												indexSummary.skipped > 0 ? styles.statusSkipped : ""
											}`}
										>
											{indexSummary.skipped}
										</span>
									</div>
								</div>

								{recentIssues.length > 0 ? (
									<div className={styles.issueList}>
										{recentIssues.map((issue) => (
											<div className={styles.issueItem} key={issue.nodeId}>
												<div className={styles.issueInfo}>
													<Chip
														color={
															issue.status === "failed" ? "danger" : "warning"
														}
														size="sm"
														variant="soft"
													>
														{issue.status === "failed" ? "失败" : "已跳过"}
													</Chip>
													<span>{issue.fileName}</span>
													{issue.error ? (
														<span className={styles.issueReason}>
															{issue.error}
														</span>
													) : null}
												</div>
												{issue.status === "failed" ? (
													<Button
														isDisabled={!savedConfig?.enabled}
														isPending={retryingNodeId === issue.nodeId}
														onPress={() => void handleRetryNode(issue.nodeId)}
														size="sm"
														variant="tertiary"
													>
														重试
													</Button>
												) : null}
											</div>
										))}
									</div>
								) : null}

								<div className={styles.probeRow}>
									<span className={styles.probeMeta}>
										{!savedConfig?.enabled
											? "启用 AI 后可执行全空间索引重建"
											: `未建索引 ${indexSummary.unindexed} 份 · 旧模型 ${indexSummary.staleModel} 份`}
									</span>
									<div className={styles.headerMeta}>
										<Button
											isDisabled={!savedConfig?.enabled}
											isPending={rebuildingMode === "incremental"}
											onPress={() => void handleRebuild(false)}
											variant="secondary"
										>
											<RotateCcw className="size-4" />
											全空间重建
										</Button>
										<Button
											isDisabled={!savedConfig?.enabled}
											isPending={rebuildingMode === "force"}
											onPress={() => void handleRebuild(true)}
											variant="tertiary"
										>
											强制重建
										</Button>
									</div>
								</div>
							</>
						) : null}
					</div>
				</>
			)}
		</section>
	);
}
