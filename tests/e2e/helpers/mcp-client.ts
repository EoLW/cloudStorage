import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect } from "@playwright/test";

export async function connect(endpoint: string, token: string) {
	const client = new Client({ name: "cloudstorage-e2e", version: "1.0" });
	try {
		await client.connect(
			new StreamableHTTPClientTransport(new URL(endpoint), {
				requestInit: { headers: { Authorization: `Bearer ${token}` } },
			}),
		);
		return client;
	} catch (error) {
		await client.close();
		throw error;
	}
}

export async function invoke(
	client: Client,
	name: string,
	args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
	const reply = await client.callTool({ name, arguments: args });
	expect(reply, name).not.toMatchObject({ isError: true });
	if (!reply.structuredContent) throw new Error(`${name} 缺少结构化结果`);
	return reply.structuredContent as Record<string, unknown>;
}

export async function rejectTool(
	client: Client,
	name: string,
	args: Record<string, unknown>,
	reason: RegExp,
) {
	expect(await client.callTool({ name, arguments: args }), name).toMatchObject({
		isError: true,
		content: [{ type: "text", text: expect.stringMatching(reason) }],
	});
}
