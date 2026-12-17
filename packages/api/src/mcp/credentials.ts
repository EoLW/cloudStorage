import type { DriveNodeRow, McpCredentialRow } from "@cloudstorage/db";

export type McpCredentialStatus =
	| "active"
	| "trashed"
	| "invalid"
	| "expired"
	| "revoked";

// 认证和控制面共用状态判断。绑定标志独立于外键，快照仅用于展示。
export function credentialStatus(
	credential: McpCredentialRow,
	root: Pick<DriveNodeRow, "id" | "type" | "deletedAt"> | null,
	now: Date,
): McpCredentialStatus {
	if (credential.revokedAt) return "revoked";
	if (credential.expiresAt && credential.expiresAt <= now) return "expired";
	if (!credential.scopedToRoot) return "active";
	if (!root || root.id !== credential.rootNodeId || root.type !== "folder")
		return "invalid";
	return root.deletedAt ? "trashed" : "active";
}
