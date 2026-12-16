import type { AiChatScopeType } from "./api-types";

export type AiChatScopeSelection =
	| {
			scopeType: "workspace";
			scopeNodeId: null;
			scopeNodeName: null;
	  }
	| {
			scopeType: "folder" | "file";
			scopeNodeId: string;
			scopeNodeName: string;
	  };

export const WORKSPACE_SCOPE: AiChatScopeSelection = {
	scopeType: "workspace",
	scopeNodeId: null,
	scopeNodeName: null,
};

export type DriveRightDrawerState =
	| { kind: "none" }
	| { kind: "details"; nodeId: string }
	| { kind: "ai-chat" };

export type AiDrawerCoordinatorState = {
	rightDrawer: DriveRightDrawerState;
	activeSessionId: string | null;
	draftScope: AiChatScopeSelection;
};

export type AiDrawerCoordinatorAction =
	| { type: "open-ai" }
	| { type: "close-ai" }
	| { type: "toggle-ai" }
	| { type: "open-details"; nodeId: string }
	| { type: "close-details" }
	| { type: "ask-in-scope"; scope: AiChatScopeSelection }
	| { type: "start-new-session"; scope?: AiChatScopeSelection }
	| { type: "select-session"; sessionId: string }
	| { type: "set-draft-scope"; scope: AiChatScopeSelection }
	| { type: "session-deleted"; sessionId: string };

export const INITIAL_AI_DRAWER_STATE: AiDrawerCoordinatorState = {
	rightDrawer: { kind: "none" },
	activeSessionId: null,
	draftScope: WORKSPACE_SCOPE,
};

/**
 * 协调右侧抽屉互斥（AI 问答抽屉与文件详情抽屉）、当前会话与新建作用域草稿。
 */
export function aiDrawerCoordinatorReducer(
	state: AiDrawerCoordinatorState,
	action: AiDrawerCoordinatorAction,
): AiDrawerCoordinatorState {
	switch (action.type) {
		case "open-ai":
			return {
				...state,
				rightDrawer: { kind: "ai-chat" },
			};
		case "close-ai":
			return state.rightDrawer.kind === "ai-chat"
				? { ...state, rightDrawer: { kind: "none" } }
				: state;
		case "toggle-ai":
			return {
				...state,
				rightDrawer:
					state.rightDrawer.kind === "ai-chat"
						? { kind: "none" }
						: { kind: "ai-chat" },
			};
		case "open-details":
			return {
				...state,
				rightDrawer: { kind: "details", nodeId: action.nodeId },
			};
		case "close-details":
			return state.rightDrawer.kind === "details"
				? { ...state, rightDrawer: { kind: "none" } }
				: state;
		case "ask-in-scope":
			return {
				rightDrawer: { kind: "ai-chat" },
				activeSessionId: null,
				draftScope: action.scope,
			};
		case "start-new-session":
			return {
				...state,
				activeSessionId: null,
				draftScope: action.scope ?? WORKSPACE_SCOPE,
			};
		case "select-session":
			return {
				...state,
				activeSessionId: action.sessionId,
			};
		case "set-draft-scope":
			return {
				...state,
				draftScope: action.scope,
			};
		case "session-deleted":
			return state.activeSessionId === action.sessionId
				? {
						...state,
						activeSessionId: null,
					}
				: state;
	}
}

export function formatScopeLabel(scope: {
	scopeType: AiChatScopeType;
	scopeNodeName: string | null;
}): string {
	if (scope.scopeType === "workspace") {
		return "全文件空间";
	}
	const prefix = scope.scopeType === "folder" ? "文件夹" : "文件";
	return scope.scopeNodeName ? `${prefix}：${scope.scopeNodeName}` : prefix;
}

export function canSubmitAiQuestion(params: {
	available: boolean;
	readOnly: boolean;
	streaming: boolean;
	question: string;
}): boolean {
	if (!params.available || params.readOnly || params.streaming) {
		return false;
	}
	return params.question.trim().length > 0;
}
