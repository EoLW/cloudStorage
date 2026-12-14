/**
 * WebDAV 路径与 href 的纯函数辅助。
 * 协议模块与接入层（尚未迁入的写/锁方法）共用同一份实现，避免复制解析逻辑。
 */

export function resolveForwardedPrefix(raw?: string | null): string {
	if (!raw) return "";
	const first = raw.split(",")[0]?.trim() ?? "";
	if (!first || first === "/") return "";
	const normalized = first.replace(/\/+$/, "");
	if (!normalized || normalized === "/") return "";
	// 仅接受安全的路径段前缀（例如 /api、/v1/api），拒绝协议、主机、空白或路径穿越。
	if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(normalized)) return "";
	if (
		normalized.split("/").some((segment) => segment === "." || segment === "..")
	) {
		return "";
	}
	return normalized;
}

export function hrefFor(
	segments: string[],
	isCollection = false,
	forwardedPrefix = "",
): string {
	const root = `${forwardedPrefix}/webdav`;
	const base = segments.length
		? `${root}/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`
		: `${root}/`;
	// RFC 4918 要求集合的 href 以斜杠结尾，Windows 重定向器据此判断能否展开子项。
	return isCollection && !base.endsWith("/") ? `${base}/` : base;
}

export function parseSegments(pathname: string): string[] {
	const relative = pathname.replace(/^\/webdav\/?/, "");
	if (!relative) return [];
	return relative
		.split("/")
		.filter(Boolean)
		.map((segment) => decodeURIComponent(segment));
}

export function parseDestinationSegments(
	pathname: string,
	forwardedPrefix = "",
): string[] | null {
	if (forwardedPrefix) {
		const prefixedRoot = `${forwardedPrefix}/webdav`;
		if (pathname === prefixedRoot || pathname.startsWith(`${prefixedRoot}/`)) {
			return parseSegments(pathname.slice(forwardedPrefix.length));
		}
	}
	if (pathname === "/webdav" || pathname.startsWith("/webdav/")) {
		return parseSegments(pathname);
	}
	return null;
}

/** 源路径与目标路径共同拒绝的段：路径穿越与 NUL 字符。 */
export function hasInvalidWebdavSegments(segments: string[]): boolean {
	return segments.some((segment) => segment === ".." || segment.includes("\0"));
}
