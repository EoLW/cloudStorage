import type { FileNode } from "./api-types";

export type FileKind =
	| "folder"
	| "image"
	| "pdf"
	| "video"
	| "audio"
	| "markdown"
	| "code"
	| "text"
	| "docx"
	| "xlsx"
	| "archive"
	| "other";

const IMAGE_EXT = new Set([
	"jpg",
	"jpeg",
	"png",
	"gif",
	"webp",
	"avif",
	"bmp",
	"svg",
	"ico",
]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v", "mkv", "ogv"]);
const AUDIO_EXT = new Set(["mp3", "wav", "ogg", "m4a", "aac", "flac", "opus"]);
const TEXT_EXT = new Set([
	"txt",
	"log",
	"csv",
	"tsv",
	"json",
	"yaml",
	"yml",
	"xml",
	"ini",
	"env",
]);
const CODE_EXT = new Set([
	"js",
	"jsx",
	"ts",
	"tsx",
	"mjs",
	"cjs",
	"css",
	"scss",
	"less",
	"html",
	"htm",
	"vue",
	"svelte",
	"py",
	"rb",
	"go",
	"rs",
	"java",
	"kt",
	"c",
	"h",
	"cpp",
	"cs",
	"php",
	"sh",
	"bash",
	"zsh",
	"ps1",
	"sql",
	"toml",
	"dockerfile",
]);
const ARCHIVE_EXT = new Set(["zip", "tar", "gz", "tgz", "rar", "7z"]);

export function extensionOf(
	node: Pick<FileNode, "name" | "extension">,
): string {
	if (node.extension) {
		return node.extension.toLowerCase();
	}
	const index = node.name.lastIndexOf(".");
	return index > 0 ? node.name.slice(index + 1).toLowerCase() : "";
}

export function getFileKind(
	node: Pick<FileNode, "name" | "extension" | "type" | "mimeType">,
): FileKind {
	if (node.type === "folder") {
		return "folder";
	}
	const ext = extensionOf(node);
	const mime = node.mimeType ?? "";

	if (IMAGE_EXT.has(ext) || mime.startsWith("image/")) {
		return ext === "svg" ? "image" : "image";
	}
	if (ext === "pdf" || mime === "application/pdf") {
		return "pdf";
	}
	if (VIDEO_EXT.has(ext) || mime.startsWith("video/")) {
		return "video";
	}
	if (AUDIO_EXT.has(ext) || mime.startsWith("audio/")) {
		return "audio";
	}
	if (ext === "md" || ext === "markdown") {
		return "markdown";
	}
	if (ext === "docx") {
		return "docx";
	}
	if (ext === "xlsx" || ext === "xlsm") {
		return "xlsx";
	}
	if (CODE_EXT.has(ext)) {
		return "code";
	}
	if (TEXT_EXT.has(ext) || mime.startsWith("text/")) {
		return "text";
	}
	if (ARCHIVE_EXT.has(ext)) {
		return "archive";
	}
	return "other";
}

export function isPreviewable(
	node: Pick<FileNode, "name" | "extension" | "type" | "mimeType">,
) {
	const kind = getFileKind(node);
	return (
		kind === "image" ||
		kind === "pdf" ||
		kind === "video" ||
		kind === "audio" ||
		kind === "markdown" ||
		kind === "code" ||
		kind === "text" ||
		kind === "docx" ||
		kind === "xlsx"
	);
}

export function isThumbnailable(
	node: Pick<FileNode, "name" | "extension" | "type" | "mimeType">,
) {
	const kind = getFileKind(node);
	return kind === "image" || kind === "video" || kind === "pdf";
}

export function isTextLike(
	node: Pick<FileNode, "name" | "extension" | "type" | "mimeType">,
) {
	const kind = getFileKind(node);
	return kind === "markdown" || kind === "code" || kind === "text";
}

const AI_EXTRA_TEXT_MIME_TYPES = new Set([
	"application/json",
	"application/yaml",
	"application/x-yaml",
	"application/xml",
	"application/javascript",
	"text/javascript",
]);

const DOCX_MIME_TYPE =
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/**
 * 判断文件节点是否属于 AI 文档索引支持的格式（与服务端 classifyAiDocumentKind 保持一致）。
 */
export function isAiIndexableFile(
	node: Pick<FileNode, "name" | "extension" | "type" | "mimeType">,
): boolean {
	if (node.type !== "file") {
		return false;
	}
	const kind = getFileKind(node);
	if (
		kind === "markdown" ||
		kind === "text" ||
		kind === "code" ||
		kind === "pdf" ||
		kind === "docx"
	) {
		return true;
	}
	const mime = (node.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return (
		node.name.trim().toLowerCase() === "dockerfile" ||
		mime === DOCX_MIME_TYPE ||
		AI_EXTRA_TEXT_MIME_TYPES.has(mime)
	);
}

export const IMAGE_MIME_BY_EXT: Record<string, string> = {
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	png: "image/png",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	bmp: "image/bmp",
	svg: "image/svg+xml",
};
