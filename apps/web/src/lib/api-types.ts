import type { AppRouter } from "@cloudstorage/api/routers/index";
import type { InferRouterInputs, InferRouterOutputs } from "@orpc/server";

export type RouterInputs = InferRouterInputs<AppRouter>;
export type RouterOutputs = InferRouterOutputs<AppRouter>;

export type AdminUser = RouterOutputs["admin"]["list"]["items"][number];
export type Role = AdminUser["role"];
export type AdminInvite =
	RouterOutputs["admin"]["listInvites"]["items"][number];

export type FileNode = RouterOutputs["files"]["list"]["items"][number];
export type FileDetail = RouterOutputs["files"]["get"];
export type TrashNode = RouterOutputs["trash"]["list"]["items"][number];
export type Crumb = RouterOutputs["files"]["list"]["breadcrumb"][number];

export type UploadTask = RouterOutputs["uploads"]["list"]["items"][number];
export type UploadStatus = UploadTask["status"];
export type UploadCreateResult = RouterOutputs["uploads"]["create"];

export type ShareInfo = RouterOutputs["shares"]["list"]["items"][number];
export type ShareExpiry = RouterInputs["shares"]["create"]["expiresIn"];
export type PublicShareInfo = RouterOutputs["publicShares"]["info"];
export type PublicShareListing = RouterOutputs["publicShares"]["list"];

export type StorageConnectionInfo =
	RouterOutputs["storage"]["list"]["items"][number];
export type StorageConnectionInput = RouterInputs["storage"]["create"];
export type StorageTestResult = RouterOutputs["storage"]["test"];

export type SyncTaskInfo =
	RouterOutputs["storage"]["sync"]["list"]["items"][number];
export type SyncItemInfo =
	RouterOutputs["storage"]["sync"]["get"]["items"][number];

export type ArchiveTaskInfo =
	RouterOutputs["archives"]["list"]["items"][number];
export type AuditLogInfo = RouterOutputs["audit"]["list"]["items"][number];
export type AppSettings = RouterOutputs["settings"]["get"];
export type WebdavCredential =
	RouterOutputs["webdav"]["listCredentials"]["items"][number];
export type McpCredential =
	RouterOutputs["mcp"]["listCredentials"]["items"][number];
export type AiIndexStatusOverview = RouterOutputs["ai"]["getIndexStatus"];
export type AiNodeIndexStatus = AiIndexStatusOverview["items"][string];
export type AiChatAvailability = RouterOutputs["ai"]["getChatAvailability"];
export type AiChatSessionSummary =
	RouterOutputs["ai"]["listSessions"]["items"][number];
export type AiChatSessionDetail = RouterOutputs["ai"]["getSession"];
export type AiChatMessageItem = AiChatSessionDetail["messages"][number];
export type AiChatCitation = AiChatMessageItem["citations"][number];
export type AiChunkLocator = AiChatCitation["locator"];
export type AiChatScopeType = AiChatSessionSummary["scopeType"];
export type {
	AiChatSseEvent,
	AiChatStreamStage,
} from "@cloudstorage/api/ai/types";
