import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { expect, type Page } from "@playwright/test";
import { Queue } from "bullmq";
import {
	AI_QUEUE_NAME,
	resolveQueueJobId,
} from "../../../apps/server/src/queue-enqueue";

import { rpc, uploadFileViaInput, waitForHydration } from "../helpers";
import { buildDocxBuffer, buildMultiPagePdfBuffer } from "./doc-fixtures";
import { invoke, rejectTool } from "./mcp-client";
import { OpenAiStubServer } from "./openai-stub";

const docx = "local.docx";
const pdf = "annual.pdf";
const pdfSize = 5 * 1024 * 1024 + 1;

async function uploadDocuments(page: Page, rootId: string, rootName: string) {
	const dir = join(process.cwd(), "test-results", "fixtures", "mcp", rootId);
	mkdirSync(dir, { recursive: true });
	const outside = `outside-${rootId}.txt`;
	const trash = "trash.txt";
	const report = buildMultiPagePdfBuffer([
		Array.from(
			{ length: 8 },
			(_, i) =>
				`CoverSection ${i + 1}: Quarterly planning notes for regional offices and teams.`,
		),
		["RevenueAlpha annual results for the sandbox."],
	]);
	// 用空格补足体积，正文仍只有两个分块。
	writeFileSync(
		join(dir, pdf),
		Buffer.concat([report, Buffer.alloc(pdfSize - report.length, 32)]),
	);
	writeFileSync(
		join(dir, docx),
		await buildDocxBuffer(["本地审批".repeat(150), "第二段复核记录"]),
	);
	writeFileSync(join(dir, outside), "RevenueAlpha outside control");
	writeFileSync(join(dir, trash), "RevenueAlpha trash control");

	await page.goto(`/files?folder=${rootId}`);
	await waitForHydration(page);
	await expect(
		page.getByRole("heading", { name: rootName, exact: true }),
	).toBeVisible();
	const names = [docx, pdf, outside, trash];
	await uploadFileViaInput(
		page,
		names.map((name) => join(dir, name)),
	);
	for (const name of names) {
		await expect(
			page.getByLabel("文件列表").getByText(name, { exact: true }),
		).toBeVisible({ timeout: 60_000 });
	}
	return { outside, trash };
}

async function verifyPages(client: Client, path: typeof docx | typeof pdf) {
	const { source, pages } =
		path === docx
			? {
					source: "local",
					pages: [
						{ text: "本地审批", locator: { kind: "docx", paragraphStart: 1 } },
						{
							text: "第二段复核记录",
							locator: { kind: "docx", paragraphEnd: 2 },
						},
					],
				}
			: {
					source: "index",
					pages: [
						{ text: "CoverSection", locator: { kind: "pdf", pageStart: 1 } },
						{ text: "RevenueAlpha", locator: { kind: "pdf", pageEnd: 2 } },
					],
				};
	let offset: unknown = 0;
	for (const [chunkIndex, expected] of pages.entries()) {
		const page = await invoke(client, "read_file_text", {
			path,
			offset,
			limit: 1,
		});
		expect(page).toMatchObject({
			path,
			source,
			unit: "chunk",
			chunks: [
				{
					chunkIndex,
					content: expect.stringContaining(expected.text),
					locator: expected.locator,
				},
			],
			nextOffset: chunkIndex === 0 ? 1 : null,
			overlapHint: expect.stringContaining("80"),
		});
		offset = page.nextOffset;
	}
}

export async function verifyMcpDocuments(
	page: Page,
	client: Client,
	rootId: string,
	rootName: string,
) {
	const url = process.env.REDIS_URL;
	if (!url) throw new Error("未配置测试栈 Redis");
	const stub = await OpenAiStubServer.start();
	const queue = new Queue(AI_QUEUE_NAME, { connection: { url } });
	const job = (nodeId: unknown) => {
		const id = resolveQueueJobId("ai.index", { nodeId });
		if (!id) throw new Error("文档缺少有效的节点标识");
		return queue.getJob(id);
	};
	const model = `mcp-embed-${rootId}`;
	const configure = (enabled: boolean) =>
		rpc(page, "/ai/updateConfig", {
			enabled,
			chat: { baseUrl: "", model: "", timeoutMs: 30_000 },
			embedding: {
				baseUrl: stub.baseUrl,
				apiKey: "mcp-test-key",
				model,
				dimensions: 1024,
				timeoutMs: 30_000,
			},
			retrieval: { topK: 8, minSimilarity: 0.5, maxFileSizeMb: 10 },
		});
	try {
		await configure(false);
		const { outside, trash } = await uploadDocuments(page, rootId, rootName);
		const info = (path: string) => invoke(client, "get_file_info", { path });
		const report = await info(pdf);
		const local = await info(docx);
		expect(report).toMatchObject({ size: pdfSize, indexStatus: "unindexed" });
		expect(local.indexStatus).toBe("unindexed");
		await verifyPages(client, docx);
		await rejectTool(client, "read_file_text", { path: pdf }, /AI.*未启用/);
		const status = (...nodeIds: unknown[]) =>
			rpc(page, "/ai/getIndexStatus", { nodeIds });
		// 入队前必须先写入 pending，关闭 AI 的读取不能留下任何索引记录。
		expect(await status(report.id, local.id)).toMatchObject({
			summary: { enabled: false, unindexed: 2, totalChunks: 0 },
		});
		expect(await job(report.id)).toBeUndefined();
		expect(await job(local.id)).toBeUndefined();
		expect(stub.requests).toHaveLength(0);

		expect(await configure(true)).toMatchObject({
			config: {
				enabled: true,
				chat: { model: "", baseUrl: "" },
				embedding: { model, baseUrl: stub.baseUrl },
			},
		});
		expect((await info(pdf)).indexStatus).toBe("unindexed");
		expect(await invoke(client, "read_file_text", { path: pdf })).toMatchObject(
			{ status: "pending" },
		);
		await expect
			.poll(() => status(report.id), { timeout: 45_000 })
			.toMatchObject({ summary: { ready: 1 } });
		expect((await job(report.id))?.data).toMatchObject({ nodeId: report.id });
		await verifyPages(client, pdf);
		expect(stub.embeddingRequests.length).toBeGreaterThan(0);

		// 先证实两份对照文件都能命中，再修改可见范围。中文查询与英文正文仅在桩的向量空间中匹配。
		const moved = await info(outside);
		const deleted = await info(trash);
		for (const nodeId of [moved.id, deleted.id]) {
			await rpc(page, "/ai/indexNode", { nodeId });
		}
		await expect
			.poll(() => status(moved.id, deleted.id), { timeout: 45_000 })
			.toMatchObject({ summary: { ready: 2 } });
		const query = "季度报表";
		const search = () => invoke(client, "semantic_search", { query });
		const hit = expect.objectContaining({
			path: pdf,
			excerpt: expect.stringContaining("RevenueAlpha"),
			locator: expect.objectContaining({ kind: "pdf", pageEnd: 2 }),
			score: expect.any(Number),
		});
		expect((await search()).hits).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ path: outside }),
				expect.objectContaining({ path: trash }),
				hit,
			]),
		);
		expect(
			await rpc(page, "/files/move", { ids: [moved.id], targetId: null }),
		).toMatchObject({ moved: 1 });
		expect(
			await rpc(page, "/files/delete", { ids: [deleted.id] }),
		).toMatchObject({ deleted: 1 });
		expect(await status(moved.id)).toMatchObject({ summary: { ready: 1 } });
		expect((await search()).hits).toEqual([hit]);
		expect(stub.embeddingRequests).toContainEqual(
			expect.objectContaining({
				model,
				body: expect.objectContaining({ input: query }),
			}),
		);
		expect(stub.chatRequests).toHaveLength(0);
	} finally {
		try {
			await configure(false);
		} finally {
			await Promise.all([queue.close(), stub.close()]);
		}
	}
}
