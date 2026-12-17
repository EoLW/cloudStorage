"use client";

import {
	useInfiniteQuery,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import { useSession } from "@/components/session-provider";
import { consumeSseStream, parseAiChatErrorResponse } from "@/lib/ai-chat-sse";
import {
	type AiChatScopeSelection,
	aiDrawerCoordinatorReducer,
	INITIAL_AI_DRAWER_STATE,
} from "@/lib/ai-drawer-state";
import {
	INITIAL_AI_CHAT_STAGE_MESSAGE,
	refreshAiSessionAfterStream,
} from "@/lib/ai-session-refresh";
import { aiChatStreamUrl, api } from "@/lib/api";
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
	saving: boolean;
	input: string;
	setInput: (text: string) => void;
	showHistory: boolean;
	setShowHistory: React.Dispatch<React.SetStateAction<boolean>>;
	hasMoreSessions: boolean;
	loadingMore: boolean;
	loadMoreSessions: () => void;
	sendQuestion: (question: string) => Promise<void>;
	stopStreaming: () => void;
	deleteSession: (sessionId: string) => Promise<void>;
	openCitationPreview: (citation: AiChatCitation) => Promise<void>;
};

const AiChatContext = createContext<AiChatContextValue | null>(null);

type DriveControls = Pick<
	AiChatContextValue,
	| "aiDrawerOpen"
	| "detailsNodeId"
	| "toggleAiDrawer"
	| "openDetailsDrawer"
	| "closeDetailsDrawer"
	| "askInScope"
	| "isStreaming"
	| "stopStreaming"
>;
const DriveControlsContext = createContext<DriveControls | null>(null);
export function useAiControls() {
	const controls = useContext(DriveControlsContext);
	if (!controls) throw new Error("缺少问答操作上下文");
	return controls;
}
export function AiChatProvider({ children }: { children: React.ReactNode }) {
	const { user } = useSession();
	return user ? (
		<PrivateChat key={user.id} userId={user.id}>
			{children}
		</PrivateChat>
	) : null;
}
function PrivateChat({
	children,
	userId,
}: {
	children: React.ReactNode;
	userId: string;
}) {
	const pathname = usePathname();
	const queryClient = useQueryClient();
	const [input, setInput] = useState("");
	const [saving, setSaving] = useState(false);
	const [showHistory, setShowHistory] = useState(false);
	const mounted = useRef(true);
	const selectionVersion = useRef(0);
	useEffect(() => {
		mounted.current = true;
		return () => {
			mounted.current = false;
			abortControllerRef.current?.abort();
			queryClient.removeQueries({ queryKey: ["ai", "sessions", userId] });
			queryClient.removeQueries({ queryKey: ["ai", "session", userId] });
		};
	}, [userId, queryClient]);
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

	const sessionsQuery = useInfiniteQuery({
		queryKey: ["ai", "sessions", userId],
		initialPageParam: 0,
		queryFn: ({ pageParam }) =>
			api.ai.listSessions({ limit: 50, offset: pageParam }),
		getNextPageParam: (last) => last.nextOffset,
		enabled: aiDrawerOpen || Boolean(coordinator.activeSessionId),
		staleTime: 10_000,
		retry: false,
	});

	const sessionDetailQuery = useQuery({
		queryKey: ["ai", "session", userId, coordinator.activeSessionId],
		queryFn: () =>
			api.ai.getSession({ sessionId: coordinator.activeSessionId as string }),
		enabled: Boolean(coordinator.activeSessionId),
		retry: false,
	});

	const openAiDrawer = useCallback(() => dispatch({ type: "open-ai" }), []);
	const closeAiDrawer = useCallback(() => dispatch({ type: "close-ai" }), []);
	const toggleAiDrawer = useCallback(() => dispatch({ type: "toggle-ai" }), []);

	useEffect(() => {
		if (pathname !== "/files") {
			dispatch({ type: "close-ai" });
		}
	}, [pathname]);
	const openDetailsDrawer = useCallback(
		(nodeId: string) => dispatch({ type: "open-details", nodeId }),
		[],
	);
	const closeDetailsDrawer = useCallback(
		() => dispatch({ type: "close-details" }),
		[],
	);
	const askInScope = useCallback((scope: AiChatScopeSelection) => {
		selectionVersion.current++;
		setShowHistory(false);
		setInput("");
		setStreamState((prev) => (prev?.active ? prev : null));
		dispatch({ type: "ask-in-scope", scope });
	}, []);
	const startNewSession = useCallback((scope?: AiChatScopeSelection) => {
		selectionVersion.current++;
		setInput("");
		dispatch({ type: "start-new-session", scope });
		setStreamState((prev) => (prev?.active ? prev : null));
	}, []);
	const selectSession = useCallback((sessionId: string) => {
		selectionVersion.current++;
		setInput("");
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

			setInput("");
			setShowHistory(false);
			const targetSessionId = coordinator.activeSessionId;
			const view = selectionVersion.current;
			const controller = new AbortController();
			abortControllerRef.current = controller;
			streamingSessionIdRef.current = targetSessionId;
			accumulatedContentRef.current = "";

			setStreamState({
				active: true,
				sessionId: targetSessionId,
				userQuestion: question,
				stage: null,
				stageMessage: INITIAL_AI_CHAT_STAGE_MESSAGE,
				content: "",
				citations: [],
				aborted: false,
				error: null,
			});

			let resolvedSessionId = targetSessionId;
			let finishedWithDone = false;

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
					if (view === selectionVersion.current)
						setInput((prev) => prev || question);
					if (httpError.readOnly && targetSessionId) {
						await Promise.all([
							queryClient.invalidateQueries({
								queryKey: ["ai", "sessions", userId],
							}),
							queryClient.invalidateQueries({
								queryKey: ["ai", "session", userId, targetSessionId],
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

				await consumeSseStream(
					response.body,
					(event) => {
						switch (event.type) {
							case "session": {
								resolvedSessionId = event.session.id;
								streamingSessionIdRef.current = event.session.id;
								if (
									view === selectionVersion.current &&
									(event.created || targetSessionId === null)
								) {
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
									queryKey: ["ai", "sessions", userId],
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
								setSaving(true);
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
								setSaving(true);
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
					},
					true,
				);
				if (!mounted.current) return;
				if (resolvedSessionId) {
					const sid = resolvedSessionId;
					await refreshAiSessionAfterStream(
						queryClient,
						userId,
						sid,
						(sessionId) => api.ai.getSession({ sessionId }),
					);
				}

				if (finishedWithDone) {
					setStreamState(null);
				}
			} catch {
				if (!mounted.current) return;
				setSaving(true);
				const aborted = controller.signal.aborted;
				const partial = accumulatedContentRef.current.trim().length > 0;
				if (view === selectionVersion.current && !partial)
					setInput((prev) => prev || question);
				setStreamState((prev) =>
					prev
						? {
								...prev,
								active: false,
								aborted,
								stage: null,
								stageMessage: "",
								error: aborted
									? null
									: finishedWithDone
										? "回答已完成，历史刷新失败，请重新打开会话"
										: "连接中断，回答可能不完整，请手动重试",
							}
						: null,
				);
				if (aborted && !partial) setStreamState(null);
				if (resolvedSessionId && !finishedWithDone) {
					try {
						if (aborted)
							await new Promise((resolve) => setTimeout(resolve, 250));
						if (!mounted.current) return;
						const detail = await refreshAiSessionAfterStream(
							queryClient,
							userId,
							resolvedSessionId,
							(sessionId) => api.ai.getSession({ sessionId }),
						);
						const last = detail.messages.at(-1);
						if (
							aborted &&
							last?.role === "assistant" &&
							last.status === "aborted" &&
							last.content === accumulatedContentRef.current
						)
							setStreamState(null);
					} catch {
						toast.error("同步问答历史失败，请重新打开会话");
					}
				}
			} finally {
				if (abortControllerRef.current === controller) {
					abortControllerRef.current = null;
					setSaving(false);
					streamingSessionIdRef.current = null;
				}
			}
		},
		[
			coordinator.activeSessionId,
			coordinator.draftScope.scopeNodeId,
			coordinator.draftScope.scopeType,
			userId,
			queryClient,
		],
	);

	const deleteSession = useCallback(
		async (sessionId: string) => {
			if (streamingSessionIdRef.current === sessionId) {
				abortControllerRef.current?.abort();
			}
			await api.ai.deleteSession({ sessionId });
			dispatch({ type: "session-deleted", sessionId });
			queryClient.removeQueries({
				queryKey: ["ai", "session", userId, sessionId],
			});
			await queryClient.invalidateQueries({
				queryKey: ["ai", "sessions", userId],
			});
			toast.success("已删除问答会话");
		},
		[queryClient, userId],
	);

	const openCitationPreview = useCallback(async (citation: AiChatCitation) => {
		try {
			const detail = await api.files.get({ id: citation.nodeId });
			setPreviewTarget({
				node: detail.node,
				citation,
			});
		} catch (error) {
			const code = (error as { code?: string })?.code;
			toast.error(
				code === "NOT_FOUND" || code === "GONE"
					? "引用文件已删除，请检查回收站"
					: "无法读取引用文件，请检查网络和登录状态后重试",
			);
		}
	}, []);

	const isStreaming = Boolean(streamState?.active);
	const controls = useMemo(
		() => ({
			aiDrawerOpen,
			detailsNodeId,
			toggleAiDrawer,
			openDetailsDrawer,
			closeDetailsDrawer,
			askInScope,
			isStreaming,
			stopStreaming,
		}),
		[
			aiDrawerOpen,
			detailsNodeId,
			toggleAiDrawer,
			openDetailsDrawer,
			closeDetailsDrawer,
			askInScope,
			isStreaming,
			stopStreaming,
		],
	);
	const sessions = useMemo(
		() => sessionsQuery.data?.pages.flatMap((page) => page.items) ?? [],
		[sessionsQuery.data],
	);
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
			sessions,
			saving,
			input,
			setInput,
			showHistory,
			setShowHistory,
			hasMoreSessions: sessionsQuery.hasNextPage,
			loadingMore: sessionsQuery.isFetchingNextPage,
			loadMoreSessions: () => void sessionsQuery.fetchNextPage(),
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
			sessions,
			saving,
			input,
			showHistory,
			sessionsQuery.hasNextPage,
			sessionsQuery.isFetchingNextPage,
			sessionsQuery.fetchNextPage,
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
		<DriveControlsContext.Provider value={controls}>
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
		</DriveControlsContext.Provider>
	);
}

export function useAiChat(): AiChatContextValue {
	const context = useContext(AiChatContext);
	if (!context) {
		throw new Error("useAiChat 必须在 AiChatProvider 内使用");
	}
	return context;
}
