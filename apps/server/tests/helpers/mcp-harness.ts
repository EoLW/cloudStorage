import { once } from "node:events";
import { resolve } from "node:path";
import { createAuth } from "@cloudstorage/auth";
import { createDb } from "@cloudstorage/db";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect } from "vitest";
import { resolveEnv } from "../../../../scripts/lib/env";
import type { Services } from "../../src/services";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
} from "./memory-ports";

export function createMcpTestServices(
	overrides: Pick<Services, "now" | "aiFetch"> = {},
) {
	const env = {
		DATABASE_URL:
			resolveEnv(resolve(import.meta.dirname, "../../../..")).DATABASE_URL ??
			"",
		NODE_ENV: "test",
		CORS_ORIGIN: "https://client.example",
		COOKIE_SECURE: "auto",
		BETTER_AUTH_SECRET: "mcp-test-auth-secret-example-0123456789abcdef",
		STORAGE_ENCRYPTION_KEY: "mcp-test-storage-key-0123456789abcdef",
	} as Services["env"];
	const db = createDb(env);
	return {
		env,
		db,
		auth: createAuth(env, db),
		storage: createMemoryStorageService(),
		queue: createMemoryQueuePort(),
		redis: null,
		redisClient: null,
		queueConnection: null as unknown as Services["queueConnection"],
		mailer: {} as Services["mailer"],
		close: () => db.$client.end(),
		...overrides,
	} satisfies Services;
}

async function connectMcpClient(endpoint: URL, token: string) {
	const client = new Client({ name: "cloudstorage-test", version: "1.0" });
	const transport = new StreamableHTTPClientTransport(endpoint, {
		requestInit: { headers: { Authorization: `Bearer ${token}` } },
	});
	try {
		await client.connect(transport);
		expect(transport.sessionId).toBeUndefined();
		return client;
	} catch (error) {
		await client.close();
		throw error;
	}
}

export async function startMcpTestServer(
	fetch: (request: Request) => Response | Promise<Response>,
) {
	const server = serve({ fetch, hostname: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("无法启动 MCP 测试服务");
	}
	const baseUrl = `http://127.0.0.1:${address.port}`;
	return {
		baseUrl,
		connect: (token: string) =>
			connectMcpClient(new URL(`${baseUrl}/mcp`), token),
		close: () =>
			new Promise<void>((done, reject) =>
				server.close((error) => (error ? reject(error) : done())),
			),
	};
}

export type McpTestServer = Awaited<ReturnType<typeof startMcpTestServer>>;
