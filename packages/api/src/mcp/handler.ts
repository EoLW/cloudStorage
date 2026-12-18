import type { McpCredentialRow } from "@cloudstorage/db";
import {
	and,
	driveNodes,
	eq,
	isNull,
	mcpCredentials,
	user,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ApiUser, Context } from "../context";
import { toAdminUser } from "../lib/serialize";
import { credentialStatus } from "./credentials";
import { registerReadTools } from "./read-tools";
import { createSandbox } from "./sandbox";
import { registerSearchTools } from "./search-tools";
import { registerReadOnlyGuard, registerWriteTools } from "./write-tools";

export type McpToolContext = {
	context: Context & { user: ApiUser };
	credential: Pick<McpCredentialRow, "id" | "permission">;
	sandbox: ReturnType<typeof createSandbox>;
	signal: AbortSignal;
};
export type McpToolRegistrar = (
	server: McpServer,
	tools: McpToolContext,
) => void;
const toolRegistrars: readonly McpToolRegistrar[] = [
	registerReadTools,
	registerSearchTools,
	registerWriteTools,
];

function unauthorized() {
	return Response.json(
		{ message: "MCP 凭据无效" },
		{ status: 401, headers: { "WWW-Authenticate": "Bearer" } },
	);
}

export async function handleMcpRequest(
	request: Request,
	context: Context,
): Promise<Response> {
	const token = /^Bearer +([^\s]+)$/i.exec(
		request.headers.get("authorization") ?? "",
	)?.[1];
	if (!token) return unauthorized();
	const now = context.now();
	const [match] = await context.db
		.select({ credential: mcpCredentials, issuer: user, root: driveNodes })
		.from(mcpCredentials)
		.innerJoin(user, eq(user.id, mcpCredentials.userId))
		.leftJoin(driveNodes, eq(driveNodes.id, mcpCredentials.rootNodeId))
		.where(
			and(
				eq(mcpCredentials.tokenHash, sha256Hex(token)),
				isNull(mcpCredentials.revokedAt),
			),
		);
	if (!match) return unauthorized();
	const status = credentialStatus(match.credential, match.root, now);
	if (status === "expired" || status === "revoked") return unauthorized();
	if (match.issuer.disabled || status !== "active")
		return Response.json({ message: "MCP 授权不可用" }, { status: 403 });
	const [used] = await context.db
		.update(mcpCredentials)
		.set({ lastUsedAt: now })
		.where(
			and(
				eq(mcpCredentials.id, match.credential.id),
				isNull(mcpCredentials.revokedAt),
			),
		)
		.returning({ id: mcpCredentials.id });
	if (!used) return unauthorized();
	// 无状态入口不建立常驻 SSE 流，也没有可删除的会话。
	if (request.method !== "POST")
		return new Response(null, {
			status: 405,
			headers: { Allow: "POST, OPTIONS" },
		});
	const server = new McpServer(
		{ name: "cloudstorage", version: "1.0.0" },
		{ capabilities: { tools: {} } },
	);
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	try {
		const { id, permission, scopedToRoot, rootNodeId } = match.credential;
		const tools: McpToolContext = {
			context: { ...context, user: toAdminUser(match.issuer) },
			credential: { id, permission },
			sandbox: createSandbox(context.db, scopedToRoot ? rootNodeId : null),
			signal: request.signal,
		};
		for (const register of toolRegistrars) register(server, tools);
		await server.connect(transport);
		if (permission !== "readWrite") registerReadOnlyGuard(transport);
		return await transport.handleRequest(request);
	} finally {
		await server.close();
	}
}
