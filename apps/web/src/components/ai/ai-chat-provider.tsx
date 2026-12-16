"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import {
	createContext,
	useCallback,
	useContext,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import { consumeSseStream, parseAiChatErrorResponse } from "@/lib/ai-chat-sse";
import {
	type AiChatScopeSelection,
	aiDrawerCoordinatorReducer,
	INITIAL_AI_DRAWER_STATE,
} from "@/lib/ai-drawer-state";
import { aiChatStreamUrl, api, errorMessage } from "@/lib/api";
import type {
	AiChatAvailability,
	AiChatCitation,
	AiChatSessionDetail,
	AiChatSessionSummary,
	AiChatStreamStage,
	FileNode,
} from "@/lib/api-types";

const PreviewDialog = dynamic(
	() =>
		import("@/components/preview/preview-dialog").then(
			(module) => module.PreviewDialog,
		),
	{ ssr: false },
);

export type AiChatStreamState = {
	active: boolean;
	sessionId: string | null;
	userQuestion: string;
	stage: AiChatStreamStage | null;
	stageMessage: string;
	content: string;
	citations: AiChatCitation[];
	aborted: boolean;
	error: string | null;
};

type AiChatContextValue = {
	aiDrawerOpen: boolean;
	detailsNodeId: string | null;
	openAiDrawer: () => void;
	closeAiDrawer: () => void;
	toggleAiDrawer: () => void;
	openDetailsDrawer: (nodeId: string) => void;
	closeDetailsDrawer: () => void;
	askInScope: (scope: AiChatScopeSelection) => void;
	startNewSession: (scope?: AiChatScopeSelection) => void;
	selectSession: (sessionId: string) => void;
	setDraftScope: (scope: AiChatScopeSelection) => void;
	activeSessionId: string | null;
	draftScope: AiChatScopeSelection;
	availability: AiChatAvailability | undefined;
	availabilityLoading: boolean;
	sessions: AiChatSessionSummary[];
	sessionsLoading: boolean;
	sessionDetail: AiChatSessionDetail | undefined;
	sessionDetailLoading: boolean;
	streamState: AiChatStreamState | null;
	isStreaming: boolean;
	sendQuestion: (question: string) => Promise<void>;
	stopStreaming: () => void;
	deleteSession: (sessionId: string) => Promise<void>;
	openCitationPreview: (citation: AiChatCitation) => Promise<void>;
};

const AiChatContext = createContext<AiChatContextValue | null>(null);

export function AiChatProvider({ children }: { children: React.ReactNode }) {
	const queryClient = useQueryClient();
	const [coordinator, dispatch] = useReducer(
		aiDrawerCoordinatorReducer,
		INITIAL_AI_DRAWER_STATE,
	);
	const [streamState, setStreamState] = useState<AiChatStreamState | null>(
		null,
	);
	const [previewTarget, setPreviewTarget] = useState<{
		node: FileNode;
		citation: AiChatCitation;
	} | null>(null);

	const abortControllerRef = useRef<AbortController | null>(null);
	const streamingSessionIdRef = useRef<string | null>(null);
	const accumulatedContentRef = useRef<string>("");

	const aiDrawerOpen = coordinator.rightDrawer.kind === "ai-chat";
	const detailsNodeId =
		coordinator.rightDrawer.kind === "details"
			? coordinator.rightDrawer.nodeId
			: null;

	const availabilityQuery = useQuery({
		queryKey: ["ai", "availability"],
		queryFn: () => api.ai.getChatAvailability(),
		staleTime: 30_000,
		retry: false,
	});

	const sessionsQuery = useQuery({
		queryKey: ["ai", "sessions"],
		queryFn: () => api.ai.listSessions({ limit: 50 }),
		enabled: aiDrawerOpen || Boolean(coordinator.activeSessionId),
		staleTime: 10_000,
		retry: false,
	});

	const sessionDetailQuery = useQuery({
		queryKey: ["ai", "session", coordinator.activeSessionId],
		queryFn: () =>
			api.ai.getSession({ sessionId: coordinator.activeSessionId as string }),
		enabled: Boolean(coordinator.activeSessionId),
		retry: false,
	});

	const openAiDrawer = useCallback(() => dispatch({ type: "open-ai" }), []);
	const closeAiDrawer = useCallback(() => dispatch({ type: "close-ai" }), []);
	const toggleAiDrawer = useCallback(() => dispatch({ type: "toggle-ai" }), []);
	const openDetailsDrawer = useCallback(
		(nodeId: string) => dispatch({ type: "open-details", nodeId }),
		[],
	);
	const closeDetailsDrawer = useCallback(
		() => dispatch({ type: "close-details" }),
		[],
	);
	const askInScope = useCallback((scope: AiChatScopeSelection) => {
		dispatch({ type: "ask-in-scope", scope });
	}, []);
	const startNewSession = useCallback((scope?: AiChatScopeSelection) => {
		dispatch({ type: "start-new-session", scope });
		setStreamState((prev) => (prev?.active ? prev : null));
	}, []);
	const selectSession = useCallback((sessionId: string) => {
		dispatch({ type: "select-session", sessionId });
		setStreamState((prev) => (prev?.active ? prev : null));
	}, []);
	const setDraftScope = useCallback((scope: AiChatScopeSelection) => {
		dispatch({ type: "set-draft-scope", scope });
	}, []);

	const stopStreaming = useCallback(() => {
		abortControllerRef.current?.abort();
	}, []);

	const sendQuestion = useCallback(
		async (rawQuestion: string) => {
			const question = rawQuestion.trim();
			if (!question) {
				return;
			}
			if (abortControllerRef.current) {
				return;
			}

			const targetSessionId = coordinator.activeSessionId;
			const controller = new AbortController();
			abortControllerRef.current = controller;
			streamingSessionIdRef.current = targetSessionId;
			accumulatedContentRef.current = "";

			setStreamState({
				active: true,
				sessionId: targetSessionId,
				userQuestion: question,
				stage: null,
				stageMessage: "正在准备问答…",
				content: "",
				citations: [],
				aborted: false,
				error: null,
			});

			let resolvedSessionId = targetSessionId;

			try {
				const body = targetSessionId
					? { sessionId: targetSessionId, question }
					: {
							question,
							scopeType: coordinator.draftScope.scopeType,
							scopeNodeId: coordinator.draftScope.scopeNodeId,
						};

				const response = await fetch(aiChatStreamUrl(), {
					method: "POST",
					credentials: "include",
					headers: {
						"Content-Type": "application/json",
						Accept: "text/event-stream",
					},
					body: JSON.stringify(body),
					signal: controller.signal,
				});

				if (!response.ok) {
					const httpError = await parseAiChatErrorResponse(response);
					if (httpError.readOnly && targetSessionId) {
						await Promise.all([
							queryClient.invalidateQueries({ queryKey: ["ai", "sessions"] }),
							queryClient.invalidateQueries({
								queryKey: ["ai", "session", targetSessionId],
							}),
						]);
					}
					setStreamState({
						active: false,
						sessionId: resolvedSessionId,
						userQuestion: question,
						stage: null,
						stageMessage: "",
						content: "",
						citations: [],
						aborted: false,
						error: httpError.message,
					});
					return;
				}

				if (!response.body) {
					throw new Error("服务端未返回流式响应");
				}

				let finishedWithDone = false;

				await consumeSseStream(response.body, (event) => {
					switch (event.type) {
						case "session": {
							resolvedSessionId = event.session.id;
							streamingSessionIdRef.current = event.session.id;
							if (event.created || targetSessionId === null) {
								dispatch({
									type: "select-session",
									sessionId: event.session.id,
								});
							}
							setStreamState((prev) =>
								prev
									? {
											...prev,
											sessionId: event.session.id,
										}
									: prev,
							);
							void queryClient.invalidateQueries({
								queryKey: ["ai", "sessions"],
							});
							break;
						}
						case "status": {
							setStreamState((prev) =>
								prev
									? {
											...prev,
											stage: event.stage,
											stageMessage: event.message,
										}
									: prev,
							);
							break;
						}
						case "citations": {
							setStreamState((prev) =>
								prev
									? {
											...prev,
											citations: event.citations,
										}
									: prev,
							);
							break;
						}
						case "delta": {
							accumulatedContentRef.current += event.text;
							setStreamState((prev) =>
								prev
									? {
											...prev,
											content: prev.content + event.text,
										}
									: prev,
							);
							break;
						}
						case "done": {
							finishedWithDone = true;
							resolvedSessionId = event.sessionId;
							streamingSessionIdRef.current = event.sessionId;
							accumulatedContentRef.current = event.content;
							setStreamState((prev) =>
								prev
									? {
											...prev,
											active: false,
											sessionId: event.sessionId,
											content: event.content,
											citations: event.citations,
											aborted: event.status === "aborted",
										}
									: prev,
							);
							break;
						}
						case "error": {
							setStreamState((prev) =>
								prev
									? {
											...prev,
											active: false,
											error: event.message,
										}
									: prev,
							);
							break;
						}
					}
				});

				if (resolvedSessionId) {
					const sid = resolvedSessionId;
					await queryClient.cancelQueries({
						queryKey: ["ai", "session", sid],
					});
					await Promise.all([
						queryClient.invalidateQueries({ queryKey: ["ai", "sessions"] }),
						queryClient.fetchQuery({
							queryKey: ["ai", "session", sid],
							queryFn: () => api.ai.getSession({ sessionId: sid }),
							staleTime: 0,
						}),
					]);
				}

				if (finishedWithDone) {
					setStreamState(null);
				}
			} catch (error) {
				if (controller.signal.aborted) {
					const hasPartialText =
						accumulatedContentRef.current.trim().length > 0;
					setStreamState((prev) =>
						prev
							? {
									...prev,
									active: false,
									aborted: true,
									stage: null,
									stageMessage: "",
								}
							: prev,
					);

					// 给服务端短暂窗口将已中止的非空回答落库，再刷新会话历史保持同步
					const sid = streamingSessionIdRef.current;
					if (sid) {
						await new Promise((resolve) => setTimeout(resolve, 250));
						const [, refreshed] = await Promise.all([
							queryClient.invalidateQueries({ queryKey: ["ai", "sessions"] }),
							queryClient.fetchQuery({
								queryKey: ["ai", "session", sid],
								queryFn: () => api.ai.getSession({ sessionId: sid }),
								staleTime: 0,
							}),
						]);
						if (!hasPartialText) {
							setStreamState(null);
						} else {
							const lastMsg =
								refreshed?.messages[refreshed.messages.length - 1];
							if (
								lastMsg?.role === "assistant" &&
								lastMsg.status === "aborted"
							) {
								setStreamState(null);
							}
						}
					} else if (!hasPartialText) {
						setStreamState(null);
					}
					return;
				}

				setStreamState((prev) =>
					prev
						? {
								...prev,
								active: false,
								error: errorMessage(error),
							}
						: null,
				);
			} finally {
				if (abortControllerRef.current === controller) {
					abortControllerRef.current = null;
					streamingSessionIdRef.current = null;
				}
			}
		},
		[
			coordinator.activeSessionId,
			coordinator.draftScope.scopeNodeId,
			coordinator.draftScope.scopeType,
			queryClient,
		],
	);

	const deleteSession = useCallback(
		async (sessionId: string) => {
			if (streamingSessionIdRef.current === sessionId) {
				abortControllerRef.current?.abort();
			}
			try {
				await api.ai.deleteSession({ sessionId });
				dispatch({ type: "session-deleted", sessionId });
				queryClient.removeQueries({ queryKey: ["ai", "session", sessionId] });
				await queryClient.invalidateQueries({ queryKey: ["ai", "sessions"] });
				toast.success("已删除问答会话");
			} catch (error) {
				toast.error(errorMessage(error));
			}
		},
		[queryClient],
	);

	const openCitationPreview = useCallback(async (citation: AiChatCitation) => {
		try {
			const detail = await api.files.get({ id: citation.nodeId });
			setPreviewTarget({
				node: detail.node,
				citation,
			});
		} catch {
			toast.error("该引用文件已移入回收站或被删除，无法预览");
		}
	}, []);

	const value = useMemo<AiChatContextValue>(
		() => ({
			aiDrawerOpen,
			detailsNodeId,
			openAiDrawer,
			closeAiDrawer,
			toggleAiDrawer,
			openDetailsDrawer,
			closeDetailsDrawer,
			askInScope,
			startNewSession,
			selectSession,
			setDraftScope,
			activeSessionId: coordinator.activeSessionId,
			draftScope: coordinator.draftScope,
			availability: availabilityQuery.data,
			availabilityLoading: availabilityQuery.isLoading,
			sessions: sessionsQuery.data?.items ?? [],
			sessionsLoading: sessionsQuery.isLoading,
			sessionDetail: sessionDetailQuery.data,
			sessionDetailLoading: sessionDetailQuery.isLoading,
			streamState,
			isStreaming: Boolean(streamState?.active),
			sendQuestion,
			stopStreaming,
			deleteSession,
			openCitationPreview,
		}),
		[
			aiDrawerOpen,
			detailsNodeId,
			openAiDrawer,
			closeAiDrawer,
			toggleAiDrawer,
			openDetailsDrawer,
			closeDetailsDrawer,
			askInScope,
			startNewSession,
			selectSession,
			setDraftScope,
			coordinator.activeSessionId,
			coordinator.draftScope,
			availabilityQuery.data,
			availabilityQuery.isLoading,
			sessionsQuery.data?.items,
			sessionsQuery.isLoading,
			sessionDetailQuery.data,
			sessionDetailQuery.isLoading,
			streamState,
			sendQuestion,
			stopStreaming,
			deleteSession,
			openCitationPreview,
		],
	);

	return (
		<AiChatContext.Provider value={value}>
			{children}
			<PreviewDialog
				citation={previewTarget?.citation ?? null}
				locator={previewTarget?.citation.locator ?? null}
				node={previewTarget?.node ?? null}
				onOpenChange={(open) => {
					if (!open) {
						setPreviewTarget(null);
					}
				}}
				open={Boolean(previewTarget)}
			/>
		</AiChatContext.Provider>
	);
}

export function useAiChat(): AiChatContextValue {
	const context = useContext(AiChatContext);
	if (!context) {
		throw new Error("useAiChat 必须在 AiChatProvider 内使用");
	}
	return context;
}
