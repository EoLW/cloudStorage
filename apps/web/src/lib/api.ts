import { client as orpcClient } from "@/utils/orpc";

/**
 * 端到端类型安全的 oRPC 客户端，直接复用 `@cloudstorage/api` 的 `AppRouter` 契约推导。
 */
export const api = orpcClient;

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
