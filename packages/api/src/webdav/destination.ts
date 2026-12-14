import { parseDestinationSegments } from "./paths";

/**
 * Destination 解析与校验结果：
 * - missing：缺少 Destination 头；
 * - invalid：URL/协议/主机/编码/非法段不通过（400「Destination 不合法」）；
 * - outside-root：路径不在 WebDAV 根下（含 prefix 根与 /webdav 回退，400「Destination 不在 WebDAV 根下」）；
 * - ok：解码后的目标段，可继续做目标锁检查与写入。
 */
export type DestinationResolution =
	| { status: "ok"; segments: string[] }
	| { status: "missing" | "invalid" | "outside-root" };

const ENCODED_DOT = /%2e/i;

/** 控制字符判断（<0x20 或 0x7f，含 NUL）；独立于正则，避免正则控制字符告警。 */
function hasControlCharacter(value: string): boolean {
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/**
 * 目标段比源路径更严格：拒绝 "."、".."、NUL、"/"、"\" 与控制字符（<0x20 或 0x7f）。
 * 源路径仍沿用 hasInvalidWebdavSegments 的既有宽松行为，不受影响。
 */
function hasInvalidDestinationSegments(segments: string[]): boolean {
	return segments.some(
		(segment) =>
			segment === "." ||
			segment === ".." ||
			segment.includes("/") ||
			segment.includes("\\") ||
			hasControlCharacter(segment),
	);
}

/**
 * 检测百分号编码的点段（%2e / %2E、%2e%2e 等）。
 * WHATWG URL 解析会把字面 .. 与编码点段一并折叠（/webdav/a/%2e%2e/b → /webdav/b），
 * 折叠后无法再区分来源；因此这里按原始 Destination 的路径部分检查：
 * - 字面 .. 交给 URL 折叠：折叠后仍在 WebDAV 根内按既有语义允许，离开根则按「不在根下」拒绝；
 * - 编码后解码为 "." 或 ".." 的段一律按非法目标段拒绝。
 * 与 URL 解析一致：先移除制表符/换行并裁剪首尾空白，再忽略 query 与 fragment。
 */
function hasEncodedDotSegments(rawDestination: string): boolean {
	const cleaned = rawDestination.replace(/[\t\n\r]/g, "").trim();
	const withoutFragment = cleaned.split("#")[0] ?? "";
	const pathOnly = withoutFragment.split("?")[0] ?? "";
	// 特殊 scheme 的 WHATWG URL 解析会把路径里的反斜杠当作 "/"：先按同样规则归一，
	// 防止 a\%2e%2e 这类写法借反斜杠绕过编码点段检查。
	const normalizedPath = pathOnly.replace(/\\/g, "/");
	for (const rawSegment of normalizedPath.split("/")) {
		if (!ENCODED_DOT.test(rawSegment)) continue;
		let decoded: string;
		try {
			decoded = decodeURIComponent(rawSegment);
		} catch {
			// 非法百分号编码留给后续 URL/段解析返回 400。
			continue;
		}
		if (decoded === "." || decoded === "..") return true;
	}
	return false;
}

/**
 * 兼容分支只适用于显式带 http/https scheme 的绝对 URL（如 https://host/...）。
 * 与 WHATWG URL 解析一致：先移除制表符/换行并裁剪首尾空白；
 * protocol-relative（原始或清理后以 // 开头）与其它 scheme 不享受前缀放行。
 */
function isAbsoluteHttpDestination(rawDestination: string): boolean {
	const cleaned = rawDestination.replace(/[\t\n\r]/g, "").trim();
	return /^https?:\/\//i.test(cleaned);
}

function firstHeaderValue(raw: string | null): string | undefined {
	const first = raw?.split(",")[0]?.trim();
	return first ? first : undefined;
}

function normalizeHost(host: string, protocol: string): string {
	let normalized = host.trim().toLowerCase();
	if (protocol === "http:" && normalized.endsWith(":80")) {
		normalized = normalized.slice(0, -3);
	} else if (protocol === "https:" && normalized.endsWith(":443")) {
		normalized = normalized.slice(0, -4);
	}
	return normalized;
}

function requestUrlHost(request: Request): string | undefined {
	try {
		const host = new URL(request.url).host;
		return host || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Destination 来源主机校验（工单 06 决策）：
 * - 允许集合：请求 URL 的 host、Host 请求头（若有）、x-forwarded-host 的第一个值（若有）。
 * - 存在 x-forwarded-host：Destination 的 host 必须属于允许集合（Next 代理场景下
 *   Destination 为外部 host、后端请求 URL 为内部 host、x-forwarded-host 为外部 host，均可通过）；否则 400。
 * - 不存在 x-forwarded-host 但解析后的 X-Forwarded-Prefix 非空，且 Destination 是带 http/https scheme 的
 *   绝对 URL：放行主机校验，仅校验路径在 WebDAV 根内。
 *   这是保持既有集成测试 webdav-worker.test.ts（X-Forwarded-Prefix: /api 且无 x-forwarded-host，
 *   Destination 用 https://drive.example.com/api/webdav/... 期望 201）不改的必要兼容策略；
 *   protocol-relative（原始或清理后以 // 开头）与其它非 http(s) 目标不享受该分支，仍按允许主机集合校验；
 *   限制是仅凭 X-Forwarded-Prefix 无法证明外部主机的合法性，部署方应确保代理覆盖该头；
 *   该决策与限制记录在工单 06 的 Comments。
 * - 其余情况（直连、无前缀、无 x-forwarded-host）：Destination 的 host 必须等于请求 URL host 或 Host 头。
 * 相对 Destination 经 new URL 以请求 URL 解析后自然同源；协议相对 //evil/... 解析为外部 host 后按上述规则拒绝。
 */
function isDestinationHostAllowed(
	destinationUrl: URL,
	request: Request,
	forwardedPrefix: string,
	rawDestination: string,
): boolean {
	const protocol = destinationUrl.protocol;
	const destinationHost = normalizeHost(destinationUrl.host, protocol);
	const allowedHosts = new Set<string>();
	const urlHost = requestUrlHost(request);
	if (urlHost) allowedHosts.add(normalizeHost(urlHost, protocol));
	const hostHeader = request.headers.get("host")?.trim();
	if (hostHeader) allowedHosts.add(normalizeHost(hostHeader, protocol));
	const rawForwardedHost = request.headers.get("x-forwarded-host");
	const forwardedHost = firstHeaderValue(rawForwardedHost);
	if (forwardedHost) {
		allowedHosts.add(normalizeHost(forwardedHost, protocol));
	}
	// 只要请求声明了 x-forwarded-host（即使值为空/首值为空），就按允许集合严格校验，
	// 不允许借 X-Forwarded-Prefix 兼容分支绕开主机校验。
	if (rawForwardedHost !== null) return allowedHosts.has(destinationHost);
	if (forwardedPrefix && isAbsoluteHttpDestination(rawDestination)) return true;
	return allowedHosts.has(destinationHost);
}

/**
 * 解析并校验 COPY/MOVE 的 Destination 头。
 * 顺序：URL 解析 → 仅允许 http/https → 来源主机 → 编码点段 → 路径在 WebDAV 根内
 * → 非空目标段 → 目标段非法字符；任何失败都映射为 400（文案由调用方区分）。
 * 路径解析沿用 parseDestinationSegments（prefix 根优先、再回退 /webdav）。
 */
export function resolveDestination(
	destinationHeader: string | null,
	request: Request,
	forwardedPrefix: string,
): DestinationResolution {
	if (!destinationHeader) return { status: "missing" };

	let url: URL;
	try {
		url = new URL(destinationHeader, request.url);
	} catch {
		return { status: "invalid" };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return { status: "invalid" };
	}
	if (
		!isDestinationHostAllowed(url, request, forwardedPrefix, destinationHeader)
	) {
		return { status: "invalid" };
	}
	if (hasEncodedDotSegments(destinationHeader)) {
		return { status: "invalid" };
	}

	let segments: string[] | null;
	try {
		segments = parseDestinationSegments(url.pathname, forwardedPrefix);
	} catch {
		// 段百分号解码失败（如 /webdav/%E0%A4%A）按非法目标处理。
		return { status: "invalid" };
	}
	if (!segments) return { status: "outside-root" };
	if (!segments.length) return { status: "invalid" };
	if (hasInvalidDestinationSegments(segments)) return { status: "invalid" };
	return { status: "ok", segments };
}
