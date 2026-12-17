const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailers",
	"transfer-encoding",
	"upgrade",
]);

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export function resolveApiInternalUrl(
	env: Record<string, string | undefined> = typeof process !== "undefined"
		? process.env
		: {},
): string {
	const configured = env.API_INTERNAL_URL?.trim();
	if (configured) {
		return configured.replace(/\/+$/, "");
	}
	const port = env.CLOUDSTORAGE_API_PORT?.trim() || env.PORT?.trim() || "3000";
	return `http://127.0.0.1:${port}`;
}

export function buildUpstreamTargetUrl(
	requestUrl: string | URL,
	internalBase = resolveApiInternalUrl(),
): URL {
	const incoming =
		typeof requestUrl === "string" ? new URL(requestUrl) : requestUrl;
	const strippedPath = incoming.pathname.replace(/^\/api(?=\/|$)/, "") || "/";
	const normalizedBase = internalBase.replace(/\/+$/, "");
	const normalizedPath = strippedPath.startsWith("/")
		? strippedPath
		: `/${strippedPath}`;
	const target = new URL(`${normalizedBase}${normalizedPath}`);
	target.search = incoming.search;
	return target;
}

export function rewriteWebdavDestinationHeader(
	destination: string,
	requestOrigin = "http://localhost",
): string {
	const trimmed = destination.trim();
	if (!trimmed) {
		return destination;
	}
	try {
		const parsed = new URL(trimmed, requestOrigin);
		if (
			parsed.pathname === "/api/webdav" ||
			parsed.pathname.startsWith("/api/webdav/")
		) {
			parsed.pathname = parsed.pathname.slice("/api".length);
			if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
				return `${parsed.pathname}${parsed.search}${parsed.hash}`;
			}
			return parsed.toString();
		}
	} catch {
		// 保留非法 Destination，交由后端 WebDAV 返回 400。
	}
	return destination;
}

function collectConnectionHeaders(headers: Headers): Set<string> {
	const connectionHeader = headers.get("connection");
	const dynamicHopByHop = new Set<string>();
	if (!connectionHeader) {
		return dynamicHopByHop;
	}
	for (const token of connectionHeader.split(",")) {
		const normalized = token.trim().toLowerCase();
		if (normalized) {
			dynamicHopByHop.add(normalized);
		}
	}
	return dynamicHopByHop;
}

export async function forwardApiRequest(
	request: Request,
	options?: {
		env?: Record<string, string | undefined>;
		fetchImpl?: typeof globalThis.fetch;
	},
): Promise<Response> {
	const env =
		options?.env ?? (typeof process !== "undefined" ? process.env : {});
	const fetchImpl = options?.fetchImpl ?? globalThis.fetch;

	const incomingUrl = new URL(request.url);
	const hadApiPrefix =
		incomingUrl.pathname === "/api" || incomingUrl.pathname.startsWith("/api/");
	const internalBase = resolveApiInternalUrl(env);
	const targetUrl = buildUpstreamTargetUrl(incomingUrl, internalBase);

	const requestHopByHop = collectConnectionHeaders(request.headers);
	const requestHeaders = new Headers();
	for (const [key, value] of request.headers.entries()) {
		const lower = key.toLowerCase();
		if (
			lower === "host" ||
			HOP_BY_HOP_HEADERS.has(lower) ||
			requestHopByHop.has(lower)
		) {
			continue;
		}
		requestHeaders.append(key, value);
	}

	// 禁止上游对流式/分片响应做二次压缩，避免 Content-Length / Range 与流内容失配。
	requestHeaders.set("accept-encoding", "identity");

	if (!requestHeaders.has("x-forwarded-proto")) {
		requestHeaders.set(
			"x-forwarded-proto",
			incomingUrl.protocol.replace(/:$/, ""),
		);
	}
	if (!requestHeaders.has("x-forwarded-host")) {
		const incomingHost = request.headers.get("host") || incomingUrl.host;
		if (incomingHost) {
			requestHeaders.set("x-forwarded-host", incomingHost);
		}
	}
	if (hadApiPrefix && !requestHeaders.has("x-forwarded-prefix")) {
		requestHeaders.set("x-forwarded-prefix", "/api");
	}

	const destination = requestHeaders.get("destination");
	if (destination) {
		requestHeaders.set(
			"destination",
			rewriteWebdavDestinationHeader(destination, incomingUrl.origin),
		);
	}

	const method = request.method.toUpperCase();
	const hasBody =
		method !== "GET" && method !== "HEAD" && request.body !== null;

	const init: RequestInit & { duplex?: "half" } = {
		method,
		headers: requestHeaders,
		redirect: "manual",
		signal: request.signal,
	};
	if (hasBody) {
		init.body = request.body;
		init.duplex = "half";
	}

	let upstream: Response;
	try {
		upstream = await fetchImpl(targetUrl, init);
	} catch (error) {
		return Response.json(
			{
				error: "BAD_GATEWAY",
				message: "上游 API 服务不可用",
				detail: error instanceof Error ? error.message : String(error),
			},
			{ status: 502 },
		);
	}

	const responseHopByHop = collectConnectionHeaders(upstream.headers);
	const responseHeaders = new Headers();
	for (const [key, value] of upstream.headers.entries()) {
		const lower = key.toLowerCase();
		if (
			lower === "set-cookie" ||
			HOP_BY_HOP_HEADERS.has(lower) ||
			responseHopByHop.has(lower)
		) {
			continue;
		}
		responseHeaders.append(key, value);
	}

	if (upstream.headers.has("content-encoding")) {
		responseHeaders.delete("content-encoding");
		responseHeaders.delete("content-length");
	}

	const setCookies =
		typeof upstream.headers.getSetCookie === "function"
			? upstream.headers.getSetCookie()
			: [];
	if (setCookies.length > 0) {
		for (const cookie of setCookies) {
			responseHeaders.append("set-cookie", cookie);
		}
	} else {
		const fallbackSetCookie = upstream.headers.get("set-cookie");
		if (fallbackSetCookie) {
			responseHeaders.append("set-cookie", fallbackSetCookie);
		}
	}

	if (incomingUrl.pathname === "/mcp" || incomingUrl.pathname === "/api/mcp") {
		// 直接传递上游流，阻止下游压缩或缓冲协议响应。
		responseHeaders.set("cache-control", "no-store, no-transform");
		responseHeaders.set("x-accel-buffering", "no");
	}

	const isNullBody =
		method === "HEAD" || NULL_BODY_STATUSES.has(upstream.status);

	return new Response(isNullBody ? null : upstream.body, {
		status: upstream.status,
		statusText: upstream.statusText,
		headers: responseHeaders,
	});
}
