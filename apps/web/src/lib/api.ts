import { client as orpcClient } from "@/utils/orpc";

import type { ApiClient } from "./api-types";

/**
 * 契约客户端。后端 procedure 尚在并行实现时，`AppRouterClient` 可能缺少部分成员；
 * 这里以共享契约 `ApiClient` 作为唯一调用面，后端落地后结构保持一致。
 */
export const api = orpcClient as unknown as ApiClient;

export const serverBaseUrl = (
	process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:3000"
).replace(/\/$/, "");

export function dataUrl(path: string) {
	return `${serverBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

export function contentUrl(nodeId: string) {
	return dataUrl(`/data/nodes/${encodeURIComponent(nodeId)}/content`);
}

export function thumbnailUrl(nodeId: string) {
	return dataUrl(`/data/nodes/${encodeURIComponent(nodeId)}/thumbnail`);
}

export function downloadUrl(nodeId: string) {
	return dataUrl(`/data/nodes/${encodeURIComponent(nodeId)}/download`);
}

export function folderZipUrl(nodeId: string) {
	return dataUrl(`/data/folders/${encodeURIComponent(nodeId)}/zip`);
}

export function shareContentUrl(token: string, nodeId: string) {
	return dataUrl(
		`/data/shares/${encodeURIComponent(token)}/nodes/${encodeURIComponent(nodeId)}/content`,
	);
}

export function shareDownloadUrl(token: string, nodeId: string) {
	return dataUrl(
		`/data/shares/${encodeURIComponent(token)}/nodes/${encodeURIComponent(nodeId)}/download`,
	);
}

export function shareZipUrl(token: string, nodeId: string) {
	return dataUrl(
		`/data/shares/${encodeURIComponent(token)}/zip?nodeId=${encodeURIComponent(nodeId)}`,
	);
}

export function sharePageUrl(token: string) {
	return `${typeof window === "undefined" ? "" : window.location.origin}/s/${token}`;
}

export function errorMessage(error: unknown): string {
	if (error instanceof Error && error.message) {
		return error.message;
	}
	if (typeof error === "string") {
		return error;
	}
	return "操作失败，请稍后重试";
}
