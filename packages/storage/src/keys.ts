import { randomBytes } from "node:crypto";
import { posix } from "node:path";

export function sanitizeBasePath(input: string | null | undefined): string {
	const raw = (input ?? "").trim();
	if (!raw) return "";
	if (raw.includes("\\") || raw.includes("\0")) {
		throw new Error("基础路径不合法");
	}
	const normalized = posix
		.normalize(raw)
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	if (normalized === ".") return "";
	const segments = normalized.split("/").filter(Boolean);
	if (segments.some((segment) => segment === ".." || segment === ".")) {
		throw new Error("基础路径不能包含上级目录");
	}
	return segments.join("/");
}

export function assertInsideBasePath(basePath: string, key: string): string {
	if (!key || key.includes("\0") || key.includes("\\")) {
		throw new Error("对象键不合法");
	}
	const normalized = posix.normalize(key.replace(/^\/+/, ""));
	if (normalized.startsWith("..") || posix.isAbsolute(normalized)) {
		throw new Error("对象键越界");
	}
	if (!basePath) return normalized;
	if (normalized === basePath) return normalized;
	if (!normalized.startsWith(`${basePath}/`)) {
		throw new Error("对象键越界");
	}
	return normalized;
}

export function joinObjectKey(basePath: string, key: string): string {
	const relative = key.replace(/^\/+/, "");
	if (!basePath) return assertInsideBasePath("", relative);
	return assertInsideBasePath(basePath, posix.join(basePath, relative));
}

export function generateObjectKey(
	extension: string | null | undefined,
	timestamp: number = Date.now(),
): string {
	const safeExtension = (extension ?? "")
		.replace(/^\./, "")
		.replace(/[^a-zA-Z0-9]/g, "")
		.slice(0, 16)
		.toLowerCase();
	const random = randomBytes(8).toString("hex");
	if (!safeExtension) return `${timestamp}-${random}`;
	return `${timestamp}-${random}.${safeExtension}`;
}

export function extractExtension(name: string): string | null {
	const index = name.lastIndexOf(".");
	if (index <= 0 || index === name.length - 1) return null;
	const extension = name.slice(index + 1);
	if (!/^[a-zA-Z0-9]{1,16}$/.test(extension)) return null;
	return extension.toLowerCase();
}
