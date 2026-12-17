"use client";

import { Alert, Button, Chip, Skeleton, Spinner } from "@heroui/react";
import {
	FileText,
	Folder,
	Globe,
	History,
	Lock,
	Plus,
	SendHorizontal,
	Settings,
	Sparkles,
	Square,
	Trash2,
	X,
} from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { ConfirmDialog } from "@/components/drive/confirm-dialog";
import { useSession } from "@/components/session-provider";
import {
	formatCitationLocator,
	formatCitationTooltip,
	parseCitationSegments,
} from "@/lib/ai-chat-citations";
import {
	canSubmitAiQuestion,
	formatScopeLabel,
	WORKSPACE_SCOPE,
} from "@/lib/ai-drawer-state";
import type { AiChatCitation, AiChatMessageItem } from "@/lib/api-types";
import { formatDateTime } from "@/lib/format";
import { href } from "@/lib/href";

import styles from "./ai-chat-drawer.module.css";
import { useAiChat } from "./ai-chat-provider";
import { ScopePickerDialog } from "./scope-picker-dialog";

function ScopeIcon({
	scopeType,
}: {
	scopeType: "workspace" | "folder" | "file";
}) {
	if (scopeType === "folder") {
		return <Folder className="size-3.5 shrink-0 text-amber-500" />;
	}
	if (scopeType === "file") {
		return <FileText className="text-accent size-3.5 shrink-0" />;
	}
	return <Globe className="text-accent size-3.5 shrink-0" />;
}

function MessageStatusChip({
	status,
}: {
	status: AiChatMessageItem["status"];
}) {
	if (status === "refused") {
		return (
			<Chip color="warning" size="sm" variant="soft">
				依据不足
			</Chip>
		);
	}
	if (status === "aborted") {
		return (
			<Chip color="default" size="sm" variant="soft">
				已中止
			</Chip>
		);
	}
	if (status === "error") {
		return (
			<Chip color="danger" size="sm" variant="soft">
				生成失败
			</Chip>
		);
	}
	return null;
}

function CitationTextBody({
	content,
	citations,
	onOpenCitation,
}: {
	content: string;
	citations: AiChatCitation[];
	onOpenCitation: (citation: AiChatCitation) => void;
}) {
	const segments = parseCitationSegments(content, citations);
	return (
		<div className={styles.messageContent}>
			{segments.map((segment, idx) =>
				segment.type === "text" ? (
					<span key={`t-${idx}`}>{segment.text}</span>
				) : (
					<button
						aria-label={`查看引用 ${segment.index}：${segment.citation.nodeName}`}
						className={styles.citationBadge}
						key={`c-${idx}-${segment.index}`}
						onClick={() => onOpenCitation(segment.citation)}
						title={formatCitationTooltip(segment.citation)}
						type="button"
					>
						{segment.index}
					</button>
				),
			)}
		</div>
	);
}

function CitationSourcesList({
	citations,
	onOpenCitation,
}: {
	citations: AiChatCitation[];
	onOpenCitation: (citation: AiChatCitation) => void;
}) {
	if (citations.length === 0) {
		return null;
	}
	return (
		<div className={styles.citationsList}>
			<div className={styles.citationsHeading}>引用来源</div>
			{citations.map((citation) => (
				<button
					className={styles.citationCard}
					key={`${citation.chunkId}-${citation.index}`}
					onClick={() => onOpenCitation(citation)}
					title={formatCitationTooltip(citation)}
					type="button"
				>
					<span className={styles.citationCardIndex}>[{citation.index}]</span>
					<div className={styles.citationCardBody}>
						<div className={styles.citationCardTitle}>
							<strong>{citation.nodeName}</strong>
							<span>{formatCitationLocator(citation.locator)}</span>
						</div>
						{citation.locator.excerpt ? (
							<span className={styles.citationCardExcerpt}>
								{citation.locator.excerpt}
							</span>
						) : null}
					</div>
				</button>
			))}
		</div>
	);
}

export function AiChatDrawer() {
	const router = useRouter();
	const { user } = useSession();
	const {
		aiDrawerOpen,
		closeAiDrawer,
		activeSessionId,
		draftScope,
		availability,
		availabilityLoading,
		sessions,
		sessionsLoading,
		saving,
		input,
		setInput,
		showHistory,
		setShowHistory,
		hasMoreSessions,
		loadingMore,
		loadMoreSessions,
		sessionDetail,
		sessionDetailLoading,
		streamState,
		isStreaming,
		startNewSession,
		selectSession,
		setDraftScope,
		sendQuestion,
		stopStreaming,
		deleteSession,
		openCitationPreview,
	} = useAiChat();

	const [scopePickerOpen, setScopePickerOpen] = useState(false);
	const [deletingId, setDeletingId] = useState<string | null>(null);
	const bodyRef = useRef<HTMLDivElement>(null);

	const isFounder = user?.role === "founder";
	const available = Boolean(availability?.enabled && availability?.configured);
	const currentSession = activeSessionId ? sessionDetail?.session : null;
	const messages = activeSessionId ? (sessionDetail?.messages ?? []) : [];
	const isReadOnly = Boolean(currentSession?.readOnly);

	const activeScope = currentSession
		? {
				scopeType: currentSession.scopeType,
				scopeNodeName: currentSession.scopeNodeName,
			}
		: draftScope;

	const persistedError =
		streamState?.error &&
		messages.at(-1)?.status === "error" &&
		messages.at(-2)?.content === streamState.userQuestion &&
		messages.at(-1)?.content === (streamState.content || streamState.error);
	const showStreamInCurrentView =
		streamState !== null && streamState.sessionId === activeSessionId;

	const streamLength = streamState?.content.length ?? 0;

	// biome-ignore lint/correctness/useExhaustiveDependencies: 新消息或流式输出增长时自动滚动到底部
	useEffect(() => {
		if (!aiDrawerOpen || showHistory) {
			return;
		}
		const el = bodyRef.current;
		if (el) {
			el.scrollTop = el.scrollHeight;
		}
	}, [
		aiDrawerOpen,
		showHistory,
		messages.length,
		streamLength,
		streamState?.stage,
	]);

	async function handleSubmit() {
		if (
			!canSubmitAiQuestion({
				available,
				readOnly: isReadOnly,
				streaming:
					isStreaming || saving || Boolean(activeSessionId && !currentSession),
				question: input,
			})
		) {
			return;
		}
		const nextQuestion = input.trim();

		setShowHistory(false);
		await sendQuestion(nextQuestion);
	}

	if (!aiDrawerOpen) {
		return null;
	}

	return (
		<>
			<aside
				aria-label="AI 问答抽屉"
				aria-modal="false"
				className={styles.panel}
				role="dialog"
			>
				<header className={styles.header}>
					<div className={styles.headerTitle}>
						<Sparkles className="text-accent size-4 shrink-0" />
						<span>AI 问答</span>
					</div>
					<div className={styles.headerActions}>
						{available ? (
							<>
								<Button
									isIconOnly
									aria-label="新建会话"
									onPress={() => {
										setShowHistory(false);
										startNewSession();
									}}
									size="sm"
									variant="ghost"
								>
									<Plus className="size-4" />
								</Button>

								<Button
									isIconOnly
									aria-label="历史会话"
									aria-pressed={showHistory}
									onPress={() => setShowHistory((prev) => !prev)}
									size="sm"
									variant={showHistory ? "secondary" : "ghost"}
								>
									<History className="size-4" />
								</Button>
							</>
						) : null}
						<Button
							isIconOnly
							aria-label="关闭 AI 问答"
							className={styles.closeTrigger}
							onPress={closeAiDrawer}
							size="sm"
							variant="ghost"
						>
							<X className="size-4" />
						</Button>
					</div>
				</header>

				{availabilityLoading ? (
					<div className={styles.body} aria-busy="true">
						<Skeleton className="h-10 rounded-lg" />
						<Skeleton className="h-24 rounded-xl" />
						<Skeleton className="h-20 rounded-xl" />
					</div>
				) : !available ? (
					<div className={styles.body}>
						<div className={styles.emptyGuide}>
							<div className={styles.emptyIcon}>
								<Sparkles className="size-6" />
							</div>
							<h3>AI 文档问答未启用</h3>
							<p>
								{isFounder
									? "完成对话与向量化模型配置并开启总开关后，即可针对云盘文档发起多轮问答与引用溯源。"
									: "当前未启用 AI 文档问答，请联系创始人管理员配置并开启。"}
							</p>
							{isFounder ? (
								<Button
									onPress={() => {
										closeAiDrawer();
										router.push(href("/admin/ai"));
									}}
									size="sm"
								>
									<Settings className="size-4" />
									前往 AI 模型配置
								</Button>
							) : null}
						</div>
					</div>
				) : showHistory ? (
					<div className={styles.body}>
						{sessionsLoading ? (
							<div className="flex flex-col gap-2" aria-busy="true">
								<Skeleton className="h-14 rounded-xl" />
								<Skeleton className="h-14 rounded-xl" />
								<Skeleton className="h-14 rounded-xl" />
							</div>
						) : sessions.length === 0 ? (
							<div className={styles.emptyGuide}>
								<div className={styles.emptyIcon}>
									<History className="size-6" />
								</div>
								<h3>暂无历史会话</h3>
								<p>发起首次提问后，你的个人问答历史会保存在这里。</p>
							</div>
						) : (
							<div className={styles.historyList}>
								{sessions.map((session) => {
									const active = session.id === activeSessionId;
									return (
										<div
											className={`${styles.historyItem} ${
												active ? styles.historyItemActive : ""
											}`}
											key={session.id}
										>
											<button
												className={styles.historyMain}
												onClick={() => {
													selectSession(session.id);
													setShowHistory(false);
												}}
												type="button"
											>
												<span
													className={styles.historyTitle}
													title={session.title}
												>
													{session.title}
												</span>
												<span className={styles.historyMeta}>
													<span>{formatScopeLabel(session)}</span>
													<span>·</span>
													<span>{session.messageCount} 条消息</span>
													<span>·</span>
													<span>{formatDateTime(session.updatedAt)}</span>
													{session.readOnly ? (
														<Chip color="warning" size="sm" variant="soft">
															只读
														</Chip>
													) : null}
												</span>
											</button>
											<Button
												isIconOnly
												aria-label={`删除会话 ${session.title}`}
												isDisabled={
													(isStreaming || saving) &&
													streamState?.sessionId === session.id
												}
												onPress={() => setDeletingId(session.id)}
												size="sm"
												variant="ghost"
											>
												<Trash2 className="text-danger size-3.5" />
											</Button>
										</div>
									);
								})}
								{hasMoreSessions ? (
									<Button
										size="sm"
										variant="secondary"
										isPending={loadingMore}
										onPress={loadMoreSessions}
									>
										加载更多会话
									</Button>
								) : null}
							</div>
						)}
					</div>
				) : (
					<>
						<div className={styles.scopeBar}>
							<div className={styles.scopeInfo}>
								<ScopeIcon scopeType={activeScope.scopeType} />
								<span
									className={styles.scopeLabel}
									title={formatScopeLabel(activeScope)}
								>
									{formatScopeLabel(activeScope)}
								</span>
								{currentSession ? (
									<Lock
										aria-label="作用域已锁定"
										className="text-muted size-3.5 shrink-0"
									/>
								) : null}
							</div>
							{!activeSessionId ? (
								<div className={styles.scopeActions}>
									{draftScope.scopeType !== "workspace" ? (
										<Button
											onPress={() => setDraftScope(WORKSPACE_SCOPE)}
											size="sm"
											variant="ghost"
										>
											全空间
										</Button>
									) : null}
									<Button
										onPress={() => setScopePickerOpen(true)}
										size="sm"
										variant="secondary"
									>
										选择范围
									</Button>
								</div>
							) : null}
						</div>

						<div className={styles.body} ref={bodyRef}>
							{isReadOnly ? (
								<Alert status="warning">
									<Alert.Indicator />
									<Alert.Content>
										<Alert.Title>当前会话已锁定为只读</Alert.Title>
										<Alert.Description>
											{currentSession?.readOnlyReason ??
												"绑定的目录或文件已进入回收站或被清除，禁止继续提问，历史回答与引用仍可浏览。"}
										</Alert.Description>
									</Alert.Content>
								</Alert>
							) : null}

							{activeSessionId &&
							sessionDetailLoading &&
							!showStreamInCurrentView ? (
								<div className="flex flex-col gap-3" aria-busy="true">
									<Skeleton className="h-12 w-3/4 self-end rounded-xl" />
									<Skeleton className="h-28 rounded-xl" />
								</div>
							) : messages.length === 0 && !showStreamInCurrentView ? (
								<div className={styles.emptyGuide}>
									<div className={styles.emptyIcon}>
										<Sparkles className="size-6" />
									</div>
									<h3>向文档提问</h3>
									<p>
										当前检索范围：{formatScopeLabel(activeScope)}
										。支持 PDF、DOCX、Markdown 与纯文本文档溯源问答。
									</p>
								</div>
							) : (
								<>
									{messages.map((msg) => (
										<div className={styles.messageRow} key={msg.id}>
											{msg.role === "user" ? (
												<div className={styles.messageUser}>{msg.content}</div>
											) : (
												<div className={styles.messageAssistant}>
													{msg.status !== "completed" ? (
														<div className={styles.messageHeader}>
															<MessageStatusChip status={msg.status} />
														</div>
													) : null}
													<CitationTextBody
														citations={msg.citations}
														content={msg.content}
														onOpenCitation={(citation) =>
															void openCitationPreview(citation)
														}
													/>
													<CitationSourcesList
														citations={msg.citations}
														onOpenCitation={(citation) =>
															void openCitationPreview(citation)
														}
													/>
												</div>
											)}
										</div>
									))}

									{showStreamInCurrentView && streamState ? (
										<>
											{!persistedError &&
											(messages[messages.length - 1]?.role !== "user" ||
												messages[messages.length - 1]?.content !==
													streamState.userQuestion) ? (
												<div className={styles.messageRow}>
													<div className={styles.messageUser}>
														{streamState.userQuestion}
													</div>
												</div>
											) : null}

											<div className={styles.messageRow}>
												<div className={styles.messageAssistant}>
													{streamState.active ? (
														<div
															className={styles.stageIndicator}
															role="status"
														>
															<Spinner size="sm" />
															<span>
																{streamState.stageMessage ||
																	(streamState.stage === "rewriting"
																		? "改写中"
																		: streamState.stage === "retrieving"
																			? "检索中"
																			: "生成中")}
															</span>
														</div>
													) : streamState.aborted ? (
														<div className={styles.messageHeader}>
															<MessageStatusChip status="aborted" />
														</div>
													) : null}

													{streamState.error ? (
														<Alert status="danger">
															<Alert.Indicator />
															<Alert.Content>
																<Alert.Title>问答异常</Alert.Title>
																<Alert.Description>
																	{streamState.error}
																	{!isReadOnly && !saving ? (
																		<Button
																			size="sm"
																			variant="secondary"
																			onPress={() =>
																				setInput(streamState.userQuestion)
																			}
																		>
																			重新填写问题
																		</Button>
																	) : null}
																</Alert.Description>
															</Alert.Content>
														</Alert>
													) : null}

													{!persistedError && streamState.content ? (
														<CitationTextBody
															citations={streamState.citations}
															content={streamState.content}
															onOpenCitation={(citation) =>
																void openCitationPreview(citation)
															}
														/>
													) : null}

													<CitationSourcesList
														citations={
															persistedError ? [] : streamState.citations
														}
														onOpenCitation={(citation) =>
															void openCitationPreview(citation)
														}
													/>
												</div>
											</div>
										</>
									) : null}
								</>
							)}
						</div>

						<footer className={styles.composer}>
							<div className={styles.composerInputRow}>
								<textarea
									aria-label="输入问题"
									className={styles.textarea}
									disabled={
										isReadOnly ||
										isStreaming ||
										Boolean(activeSessionId && !currentSession)
									}
									onChange={(event) => setInput(event.target.value)}
									onKeyDown={(event) => {
										if (
											event.key === "Enter" &&
											!event.shiftKey &&
											!event.nativeEvent.isComposing
										) {
											event.preventDefault();
											void handleSubmit();
										}
									}}
									placeholder={
										isReadOnly
											? "当前会话只读，无法继续提问"
											: "输入问题，按 Enter 发送（Shift+Enter 换行）"
									}
									rows={2}
									value={input}
								/>
								{isStreaming ? (
									<Button
										aria-label="停止生成"
										onPress={stopStreaming}
										size="sm"
										variant="danger-soft"
									>
										<Square className="size-3.5" />
										停止
									</Button>
								) : (
									<Button
										aria-label="发送问题"
										isDisabled={
											!canSubmitAiQuestion({
												available,
												readOnly: isReadOnly,
												streaming:
													isStreaming ||
													saving ||
													Boolean(activeSessionId && !currentSession),
												question: input,
											})
										}
										onPress={() => void handleSubmit()}
										size="sm"
									>
										<SendHorizontal className="size-4" />
										{saving ? "保存中" : "发送"}
									</Button>
								)}
							</div>
						</footer>
					</>
				)}
			</aside>

			<ConfirmDialog
				open={deletingId !== null}
				onOpenChange={(open) => {
					if (!open) setDeletingId(null);
				}}
				title="删除问答会话"
				description="该会话的全部消息和引用将永久删除，无法恢复。"
				confirmLabel="永久删除"
				danger
				onConfirm={async () => {
					if (deletingId) await deleteSession(deletingId);
				}}
			/>
			<ScopePickerDialog
				currentScope={draftScope}
				onOpenChange={setScopePickerOpen}
				onSelect={setDraftScope}
				open={scopePickerOpen}
			/>
		</>
	);
}
