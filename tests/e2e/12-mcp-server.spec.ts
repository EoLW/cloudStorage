import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";
import {
	confirmDialog,
	createFolder,
	DIRECT_API_URL,
	ensureLoggedIn,
	menuAction,
	openContextMenu,
	rpc,
	WEB_URL,
} from "./helpers";
import { connect, invoke, rejectTool } from "./helpers/mcp-client";
import { verifyMcpDocuments } from "./helpers/mcp-documents";

async function issue(page: Page, name: string, folder?: string) {
	await page.goto("/settings/mcp");
	await page.getByRole("button", { name: "新建凭据" }).click();
	await page.getByLabel("凭据名称").fill(name);
	if (folder) {
		await page.getByRole("radio", { name: "读写" }).check();
		await page.getByRole("button", { name: "选择文件夹" }).click();
		await page.getByRole("button", { name: folder, exact: true }).click();
		await page.getByRole("button", { name: "选择此文件夹" }).click();
	} else {
		await expect(page.getByRole("radio", { name: "只读" })).toBeChecked();
	}
	await page.getByRole("button", { name: "生成凭据" }).click();
	const dialog = page.getByRole("dialog", { name: "MCP 凭据已生成" });
	const token = await dialog.locator("code").textContent();
	if (!token) throw new Error("签发弹窗缺少一次性令牌");
	await dialog.getByRole("button", { name: "我已保存" }).click();
	const row = page.getByRole("listitem").filter({ hasText: name });
	await expect(row).toContainText(folder ?? "全文件空间");
	await expect(row).toContainText(folder ? "读写" : "只读");
	const { items } = await rpc<{
		items: { id: string; name: string; rootNodeId: string | null }[];
	}>(page, "/mcp/listCredentials");
	const item = items.find((entry) => entry.name === name);
	if (!item) throw new Error("凭据未出现在本人列表中");
	return { ...item, token };
}

async function createSandbox(page: Page) {
	await ensureLoggedIn(page);
	const rootName = `MCP-${Date.now()}`;
	await createFolder(page, rootName);
	const writer = await issue(page, `归档-${rootName}`, rootName);
	if (!writer.rootNodeId) throw new Error("凭据未绑定原文件夹");
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.getByRole("button", { name: "复制地址", exact: true }).click();
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toBe(`${WEB_URL}/mcp`);
	const proxy = await connect(
		await page.evaluate(() => navigator.clipboard.readText()),
		writer.token,
	);
	return { proxy, rootName, rootId: writer.rootNodeId, writer };
}

test("同源代理读取本地 DOCX、按需索引 PDF 并在沙箱内检索", async ({ page }) => {
	test.setTimeout(180_000);
	const { proxy, rootId, rootName } = await createSandbox(page);
	try {
		await verifyMcpDocuments(page, proxy, rootId, rootName);
	} finally {
		await proxy.close();
	}
});

const writes = {
	create_folder: { path: "资料" },
	write_text_file: { path: "记录.txt", content: "原文" },
	rename_node: { path: "记录.txt", newName: "汇总.txt" },
	move_node: { path: "汇总.txt", targetParentPath: "资料" },
	copy_node: { path: "资料/汇总.txt", targetParentPath: "" },
	delete_node: { path: "汇总.txt" },
};

async function verifyWrites(page: Page, client: Client, rootId: string) {
	const run = (tool: keyof typeof writes) => invoke(client, tool, writes[tool]);
	const folder = await run("create_folder");
	const original = await run("write_text_file");
	await rejectTool(
		client,
		"write_text_file",
		{ path: "记录.txt", content: "冲突" },
		/同名/,
	);
	expect(
		await invoke(client, "read_file_text", { path: "记录.txt" }),
	).toMatchObject({ text: "原文" });
	const replacement = await invoke(client, "write_text_file", {
		path: "记录.txt",
		content: "甲乙\n丙丁",
		conflict: "overwrite",
	});
	expect(replacement.id).not.toBe(original.id);
	expect(await run("rename_node")).toMatchObject({
		id: replacement.id,
		path: "汇总.txt",
	});
	expect(await run("move_node")).toMatchObject({
		id: replacement.id,
		path: "资料/汇总.txt",
	});
	const copy = await run("copy_node");
	expect(copy.path).toBe("汇总.txt");
	expect(copy.id).not.toBe(replacement.id);
	expect(await run("delete_node")).toMatchObject({ id: copy.id });
	const trash = await rpc<{ items: { id: string }[] }>(page, "/trash/list");
	expect(trash.items.map((item) => item.id)).toEqual(
		expect.arrayContaining([original.id, copy.id]),
	);
	expect(await invoke(client, "list_directory")).toMatchObject({
		items: [{ id: folder.id, path: "资料" }],
	});
	const path = "资料/汇总.txt";
	expect(await invoke(client, "search_files", { query: "汇总" })).toMatchObject(
		{ items: [{ id: replacement.id, path }] },
	);
	const first = await invoke(client, "read_file_text", {
		path,
		unit: "line",
		limit: 1,
	});
	expect(first).toMatchObject({ text: "甲乙\n", nextOffset: 1 });
	expect(
		await invoke(client, "read_file_text", {
			path,
			unit: "line",
			offset: first.nextOffset,
		}),
	).toMatchObject({ text: "丙丁", nextOffset: null });
	await rejectTool(
		client,
		"rename_node",
		{ nodeId: rootId, newName: "改名" },
		/沙箱根/,
	);
	await rejectTool(
		client,
		"move_node",
		{ path: "", targetParentId: folder.id },
		/沙箱根/,
	);
	await rejectTool(client, "delete_node", { nodeId: rootId }, /沙箱根/);
	const { quota } = await rpc<{ quota: { systemQuotaBytes: number | null } }>(
		page,
		"/settings/get",
	);
	try {
		await rpc(page, "/settings/updateQuota", { systemQuotaBytes: 1 });
		await rejectTool(
			client,
			"write_text_file",
			{ path: "超额.txt", content: "新增" },
			/空间不足/,
		);
		await rejectTool(client, "copy_node", writes.copy_node, /空间不足/);
	} finally {
		await rpc(page, "/settings/updateQuota", {
			systemQuotaBytes: quota.systemQuotaBytes,
		});
	}
}

async function verifyAudit(page: Page, readerId: string, writerId: string) {
	await page.goto("/admin/audit");
	const rows = page.getByRole("row").filter({ hasText: '"source":"mcp"' });
	for (const [id, actions] of [
		[readerId, ["credential_create", "credential_revoke"]],
		[writerId, ["credential_create", ...Object.keys(writes)]],
	] as const) {
		for (const action of actions) {
			const entries = rows
				.filter({ hasText: id })
				.filter({ hasText: `mcp.${action}` });
			await expect(entries).toHaveCount(action === "write_text_file" ? 2 : 1);
		}
	}
}

test("直连只读双重限制、沙箱六项写入、配额与根保护、撤销及审计", async ({
	page,
}) => {
	const { proxy, rootId, rootName, writer } = await createSandbox(page);
	try {
		const reader = await issue(page, `浏览-${rootName}`);
		expect(reader.rootNodeId).toBeNull();
		const direct = await connect(`${DIRECT_API_URL}/mcp`, reader.token);
		try {
			expect(
				await invoke(direct, "get_file_info", { path: rootName }),
			).toMatchObject({ id: rootId });
			const visible = (await direct.listTools()).tools.map((t) => t.name);
			const writable = (await proxy.listTools()).tools.map((t) => t.name);
			for (const [name, args] of Object.entries(writes)) {
				expect(visible).not.toContain(name);
				expect(writable).toContain(name);
				await rejectTool(direct, name, args, /只读/);
			}
			await verifyWrites(page, proxy, rootId);
			await page
				.getByRole("button", { name: `撤销凭据 ${reader.name}` })
				.click();
			await confirmDialog(page, "撤销");
			await expect(
				page.getByRole("listitem").filter({ hasText: reader.name }),
			).toContainText("已撤销");
			await expect(direct.ping()).rejects.toMatchObject({ code: 401 });
			await proxy.ping();
			await verifyAudit(page, reader.id, writer.id);
		} finally {
			await direct.close();
		}
	} finally {
		await proxy.close();
	}
});

async function trashRoot(page: Page, name: string) {
	await page.goto("/files");
	await expect(page.getByText(name, { exact: true })).toBeVisible();
	await openContextMenu(page, name);
	await menuAction(page, "删除");
	await confirmDialog(page, "移入回收站");
	await expect(page.getByText(name, { exact: true })).toHaveCount(0);
	await page.goto("/trash");
	const row = page.getByRole("row").filter({ hasText: name });
	await expect(row).toBeVisible();
	return row;
}

test("原文件夹回收时暂停、恢复后续用，永久清除后同名新建不重绑", async ({
	page,
}) => {
	const { proxy, rootId, rootName, writer } = await createSandbox(page);
	try {
		const info = () => invoke(proxy, "get_file_info");
		expect(await info()).toMatchObject({ id: rootId, path: "" });
		const first = await trashRoot(page, rootName);
		await expect(proxy.ping()).rejects.toMatchObject({ code: 403 });
		await first.getByLabel("恢复", { exact: true }).click();
		await expect(first).toHaveCount(0);
		expect(await info()).toMatchObject({ id: rootId, path: "" });
		const second = await trashRoot(page, rootName);
		await second.getByLabel("永久删除", { exact: true }).click();
		await confirmDialog(page, "永久删除");
		await expect(second).toHaveCount(0);
		await page.goto("/files");
		await createFolder(page, rootName);
		await expect(proxy.listTools()).rejects.toMatchObject({ code: 403 });
		await expect(
			proxy.callTool({ name: "list_directory", arguments: {} }),
		).rejects.toMatchObject({ code: 403 });
		await page.goto("/settings/mcp");
		await expect(
			page.getByRole("listitem").filter({ hasText: writer.name }),
		).toContainText("原目录永久清除已失效");
	} finally {
		await proxy.close();
	}
});
