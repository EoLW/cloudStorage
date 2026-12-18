import type { NextRequest } from "next/server";

import { forwardApiRequest } from "./lib/api-proxy";

export function proxy(request: NextRequest): Promise<Response> {
	return forwardApiRequest(request);
}

export const config = {
	matcher: [
		"/webdav",
		"/webdav/:path*",
		"/api/webdav",
		"/api/webdav/:path*",
		"/mcp",
		"/api/mcp",
	],
};
