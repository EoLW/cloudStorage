import { badRequest } from "./errors";

const MAX_NAME_LENGTH = 255;

export type ValidName = {
	name: string;
	normalized: string;
};

export function normalizeNfc(value: string): string {
	return value.normalize("NFC");
}

/**
 * 名称匹配键：先去除首尾空白，再做 Unicode NFC 归一与小写。
 * 与 validateNodeName 的 trim 语义同源（节点存储与按名匹配都使用 trim 后的名称）；
 * 文件空间同名查找、WebDAV 路径解析、锁键与目标路径比较都走这一份实现。
 */
export function normalizeNameKey(name: string): string {
	return normalizeNfc(name.trim()).toLowerCase();
}

export function validateNodeName(rawName: string): ValidName {
	// trim 后存储与匹配：normalizeNameKey 对原始名称也做 trim，保证路径/锁键与节点名同源。
	const trimmed = rawName.trim();
	if (!trimmed) throw badRequest("名称不能为空");
	if (trimmed === "." || trimmed === "..")
		throw badRequest("名称不能是 . 或 ..");
	if (trimmed.length > MAX_NAME_LENGTH)
		throw badRequest("名称长度不能超过 255 个字符");
	if (/[\\/\0]/.test(trimmed)) throw badRequest("名称不能包含斜杠或空字符");
	// biome-ignore lint/suspicious/noControlCharactersInRegex: 明确拒绝控制字符
	if (/[\u0000-\u001f\u007f]/.test(trimmed))
		throw badRequest("名称不能包含控制字符");
	const name = normalizeNfc(trimmed);
	return { name, normalized: normalizeNameKey(name) };
}

export function withSuffix(name: string, index: number): string {
	const dot = name.lastIndexOf(".");
	if (dot <= 0 || dot === name.length - 1) return `${name} (${index})`;
	return `${name.slice(0, dot)} (${index})${name.slice(dot)}`;
}

export function appendUniqueSuffix(
	name: string,
	existing: Set<string>,
): string {
	let candidate = name;
	let index = 1;
	while (existing.has(normalizeNameKey(candidate))) {
		candidate = withSuffix(name, index);
		index += 1;
		if (index > 10_000) throw badRequest("无法生成不重复的名称");
	}
	return candidate;
}

export function relativeSegments(
	relativePath: string | null | undefined,
): string[] {
	if (!relativePath) return [];
	const segments = relativePath
		.replace(/\\/g, "/")
		.split("/")
		.map((segment) => segment.trim())
		.filter((segment) => segment && segment !== ".");
	if (segments.some((segment) => segment === "..")) {
		throw badRequest("上传路径不能包含上级目录");
	}
	return segments;
}

export function joinDisplayPath(segments: string[]): string {
	return segments.join("/");
}

export function guessMimeType(name: string): string | null {
	const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
	const map: Record<string, string> = {
		txt: "text/plain",
		md: "text/markdown",
		json: "application/json",
		yaml: "application/yaml",
		yml: "application/yaml",
		xml: "application/xml",
		csv: "text/csv",
		html: "text/html",
		css: "text/css",
		js: "text/javascript",
		ts: "text/plain",
		png: "image/png",
		jpg: "image/jpeg",
		jpeg: "image/jpeg",
		gif: "image/gif",
		webp: "image/webp",
		avif: "image/avif",
		svg: "image/svg+xml",
		pdf: "application/pdf",
		mp4: "video/mp4",
		webm: "video/webm",
		mp3: "audio/mpeg",
		wav: "audio/wav",
		ogg: "audio/ogg",
		zip: "application/zip",
		docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	};
	return map[extension] ?? null;
}

export function extensionOf(name: string): string | null {
	const dot = name.lastIndexOf(".");
	if (dot <= 0 || dot === name.length - 1) return null;
	const extension = name.slice(dot + 1).toLowerCase();
	return /^[a-z0-9]{1,16}$/.test(extension) ? extension : null;
}
