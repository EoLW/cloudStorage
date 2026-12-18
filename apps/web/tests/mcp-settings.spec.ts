import { expect, type Page, test } from "@playwright/test";
import type { McpCredential as Credential } from "../src/lib/api-types";

function credential(status: Credential["status"]): Credential {
	const scoped = status === "invalid" || status === "trashed";
	return {
		id: status,
		name: `设备-${status}`,
		tokenPrefix: "mcp_fake0000",
		permission: scoped ? "readWrite" : "read",
		scopedToRoot: scoped,
		rootNodeId: status === "trashed" ? "folder" : null,
		rootNodeName: scoped ? "项目资料" : null,
		createdAt: "2025-01-01T00:00:00Z",
		lastUsedAt: null,
		expiresAt: status === "expired" ? "2025-01-07T00:00:00Z" : null,
		revokedAt: status === "revoked" ? "2025-01-02T00:00:00Z" : null,
		status,
	};
}

// 在独立 Web 进程中挂载完整页面，仅替换网络边界，不执行全栈 E2E 的数据库重置。
const origin = process.env.E2E_WEB_URL ?? "http://127.0.0.1:3001";

async function openSettings(
	page: Page,
	role: "founder" | "admin" | null,
	items: Credential[] = [],
) {
	await page.route("**/rpc/**", async (route) => {
		const method = new URL(route.request().url()).pathname.split("/rpc/")[1];
		const user = role ? { id: role, role, name: "测试管理员" } : null;
		const json =
			method === "auth/session"
				? { user, mustChangePassword: false }
				: method === "mcp/listCredentials"
					? { items }
					: { items: [] };
		await route.fulfill({ json: { json } });
	});
	await page.goto(`${origin}/settings/mcp`);
}

for (const role of ["founder", "admin"] as const) {
	test(`${role} 可通过 WebDAV 旁的入口管理 MCP`, async ({ page }) => {
		await openSettings(page, role);
		const nav = page.getByRole("navigation", { name: "主导航" });
		await expect(nav.locator('a[href="/settings/webdav"] + a')).toHaveAttribute(
			"href",
			"/settings/mcp",
		);
		await expect(nav.getByRole("link", { name: "MCP 接入" })).toHaveAttribute(
			"aria-current",
			"page",
		);
		await expect(page.getByRole("heading", { name: "MCP 接入" })).toBeVisible();
	});
}

test("仅有分享访问权限时转到登录页", async ({ page }) => {
	await openSettings(page, null);
	await expect(page).toHaveURL(/\/login\?next=%2Fsettings%2Fmcp/);
	await expect(page.getByRole("button", { name: "新建凭据" })).toHaveCount(0);
});

async function copyFrom(page: Page, name: string) {
	const button = page.getByRole("button", { name, exact: true });
	await expect(button).toBeVisible();
	await button.click();
	return page.evaluate(() => navigator.clipboard.readText());
}

test("复制当前接入地址及带占位符的 Cursor 配置", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.emulateMedia({ colorScheme: "dark" });
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await openSettings(page, "admin");
	expect(await copyFrom(page, "复制地址")).toBe(`${origin}/mcp`);
	await page.getByText("Cursor 配置示例").click();
	const example = page.locator("pre").filter({ hasText: "<MCP_TOKEN>" });
	await expect(example).toBeVisible();
	expect((await example.boundingBox())?.width).toBeGreaterThan(280);
	const config = JSON.parse(await copyFrom(page, "复制配置示例"));
	expect(config.mcpServers.cloudstorage).toEqual({
		url: `${origin}/mcp`,
		headers: { Authorization: "Bearer <MCP_TOKEN>" },
	});
});

test("五种状态与绑定范围独立展示，永久清除后仍显示原文件夹", async ({
	page,
}) => {
	const states = [
		["active", "正常"],
		["trashed", "文件夹在回收站"],
		["invalid", "原文件夹已失效"],
		["expired", "已过期"],
		["revoked", "已撤销"],
	] as const;
	await openSettings(
		page,
		"admin",
		states.map(([status]) => credential(status)),
	);
	for (const [status, label] of states) {
		const row = page
			.getByRole("listitem")
			.filter({ hasText: `设备-${status}` });
		await expect(row).toContainText(label);
		await expect(row).toContainText("mcp_fake0000…");
		await expect(row).toContainText("最后使用");
		await expect(row).toContainText("创建于");
		const scoped = status === "invalid" || status === "trashed";
		await expect(row).toContainText(scoped ? "项目资料" : "全文件空间");
		await expect(row).toContainText(scoped ? "读写" : "只读");
	}
});

test("遇到未知凭据状态时保留访问范围并显示状态未知", async ({ page }) => {
	await openSettings(page, "admin", [
		{ ...credential("active"), status: "future" as Credential["status"] },
	]);
	const row = page.getByRole("listitem").filter({ hasText: "设备-active" });
	await expect(row).toContainText("状态未知");
	await expect(row).toContainText("全文件空间");
});

test("签发文件夹读写凭据后只在本次弹窗复制真实令牌", async ({ page }) => {
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	const items: Credential[] = [];
	await openSettings(page, "admin", items);
	const root = { id: null, name: "全部文件" };
	const folder = { id: "folder-1", name: "项目资料" };
	const { promise: folderReady, resolve: finishLoading } =
		Promise.withResolvers<void>();
	await page.route("**/rpc/files/list", async (route) => {
		const inside = route.request().postDataJSON().json.parentId === folder.id;
		if (inside) await folderReady;
		await route.fulfill({
			json: {
				json: inside
					? { breadcrumb: [root, folder], items: [] }
					: { breadcrumb: [root], items: [folder] },
			},
		});
	});
	const token = "mcp_fake0000_test_token";
	await page.route("**/rpc/mcp/createCredential", async (route) => {
		const input = route.request().postDataJSON().json;
		const created = {
			...credential("active"),
			...input,
			scopedToRoot: true,
			rootNodeName: folder.name,
		};
		items.push(created);
		await route.fulfill({ json: { json: { credential: created, token } } });
	});
	const create = page.getByRole("button", { name: "新建凭据" });
	await expect(create).toBeVisible();
	await create.click();
	await page.getByLabel("凭据名称").fill("桌面助手");
	await page.getByRole("radio", { name: "读写" }).check();
	await page.getByRole("radio", { name: "7 天", exact: true }).check();
	await page.getByRole("button", { name: "选择文件夹" }).click();
	const choose = page.getByRole("button", { name: "选择此文件夹" });
	await expect(page.getByRole("button", { name: "项目资料" })).toBeVisible();
	await expect(choose).toBeDisabled();
	await page.getByRole("button", { name: "项目资料" }).click();
	await expect(choose).toBeDisabled();
	finishLoading();
	await expect(page.getByText("此文件夹为空", { exact: false })).toBeVisible();
	await choose.click();
	await expect(
		page.getByRole("dialog", { name: "新建 MCP 凭据" }),
	).toContainText(folder.name);
	const request = page.waitForRequest("**/rpc/mcp/createCredential");
	await page.getByRole("button", { name: "生成凭据" }).click();
	const input = (await request).postDataJSON().json;
	expect(input).toMatchObject({
		name: "桌面助手",
		permission: "readWrite",
		rootNodeId: folder.id,
	});
	expect(
		Math.abs(Date.parse(input.expiresAt) - Date.now() - 7 * 86400000),
	).toBeLessThan(10000);
	await expect(page.getByText(token, { exact: true })).toBeVisible();
	expect(await copyFrom(page, "复制令牌")).toBe(token);
	const config = JSON.parse(await copyFrom(page, "复制含令牌的配置"));
	expect(config.mcpServers.cloudstorage.headers.Authorization).toBe(
		`Bearer ${token}`,
	);
	await page.getByRole("button", { name: "我已保存" }).click();
	await expect(page.getByText(token)).toHaveCount(0);
	await expect(
		page.getByRole("listitem").filter({ hasText: "桌面助手" }),
	).toContainText("项目资料");
	expect(await copyFrom(page, "复制配置示例")).not.toContain(token);
	await create.click();
	await expect(page.getByLabel("凭据名称")).toHaveValue("");
	await expect(page.getByRole("radio", { name: "只读" })).toBeChecked();
	await expect(page.getByRole("dialog")).toContainText("全文件空间");
});

test("可选第 201 个文件夹，签发期间锁定参数，失败后可修改", async ({
	page,
}) => {
	await openSettings(page, "admin");
	const root = { id: null, name: "全部文件" };
	const firstPage = Array.from({ length: 200 }, (_, index) => ({
		id: `folder-${index + 1}`,
		name: `资料 ${index + 1}`,
	}));
	const target = { id: "folder-201", name: "项目归档" };
	await page.route("**/rpc/files/list", async (route) => {
		const { parentId, cursor } = route.request().postDataJSON().json;
		const json =
			parentId === target.id
				? { breadcrumb: [root, target], items: [], nextCursor: null }
				: cursor === "folder-200"
					? { breadcrumb: [root], items: [target], nextCursor: null }
					: { breadcrumb: [root], items: firstPage, nextCursor: "folder-200" };
		await route.fulfill({ json: { json } });
	});
	const pending = Promise.withResolvers<void>();
	await page.route("**/rpc/mcp/createCredential", async (route) => {
		await pending.promise;
		await route.fulfill({ status: 500, json: { message: "签发失败" } });
	});

	await page.getByRole("button", { name: "新建凭据" }).click();
	const name = page.getByLabel("凭据名称");
	await name.fill("归档助手");
	await expect(page.getByRole("radio", { name: "30 天" })).toBeChecked();
	await page.getByRole("radio", { name: "永不过期" }).check();
	await page.getByRole("button", { name: "选择文件夹" }).click();
	const more = page.getByRole("button", { name: "加载更多" });
	await more.click();
	const folder = page.getByRole("button", { name: target.name });
	await expect(folder).toBeVisible();
	await expect(
		page.getByRole("button", { name: "资料 1", exact: true }),
	).toBeVisible();
	await expect(more).toHaveCount(0);
	await folder.click();
	await page.getByRole("button", { name: "选择此文件夹" }).click();

	const submit = page.getByRole("button", { name: "生成凭据" });
	const request = page.waitForRequest("**/rpc/mcp/createCredential");
	await submit.click();
	expect((await request).postDataJSON().json).toMatchObject({
		rootNodeId: target.id,
		expiresAt: null,
	});
	const controls = [
		name,
		page.getByRole("radio", { name: "读写" }),
		page.getByRole("radio", { name: "永不过期" }),
		page.getByRole("button", { name: "更改文件夹" }),
		page.getByRole("button", { name: "改为全文件空间" }),
		submit,
	];
	try {
		for (const control of controls) await expect(control).toBeDisabled();
	} finally {
		pending.resolve();
	}
	await expect(page.getByRole("dialog").getByRole("alert")).toHaveText(
		"凭据生成失败，核对文件夹和有效期后重试。",
	);
	for (const control of controls) await expect(control).toBeEnabled();
	await expect(name).toHaveValue("归档助手");
	await expect(page.getByRole("dialog")).toContainText(target.name);
});

test("撤销需二次确认，取消不发送请求，成功后刷新列表", async ({ page }) => {
	const item = credential("active");
	await openSettings(page, "admin", [item]);
	const revoked: string[] = [];
	await page.route("**/rpc/mcp/revokeCredential", async (route) => {
		revoked.push(route.request().postDataJSON().json.id);
		item.status = "revoked";
		item.revokedAt = new Date().toISOString();
		await route.fulfill({ json: { json: { ok: true } } });
	});
	const revoke = page.getByRole("button", { name: "撤销凭据" });
	await expect(revoke).toBeVisible();
	await revoke.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toContainText(item.name);
	await dialog.getByRole("button", { name: "取消" }).click();
	await revoke.click();
	expect(revoked).toEqual([]);
	await dialog.getByRole("button", { name: "撤销", exact: true }).click();
	await expect(
		page.getByRole("listitem").filter({ hasText: item.name }),
	).toContainText("已撤销");
	expect(revoked).toEqual([item.id]);
	await expect(revoke).toBeDisabled();
});

test("撤销失败时只提示重新核对状态，不展示上游原文", async ({ page }) => {
	await openSettings(page, "admin", [credential("active")]);
	await page.route("**/rpc/mcp/revokeCredential", (route) =>
		route.fulfill({
			status: 500,
			json: {
				json: {
					code: "INTERNAL_SERVER_ERROR",
					message: "private upstream error",
				},
			},
		}),
	);
	await page.getByRole("button", { name: "撤销凭据" }).click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: "撤销", exact: true }).click();
	await expect(dialog).toContainText("刷新凭据列表后重试");
	await expect(page.locator("body")).not.toContainText(
		"private upstream error",
	);
});
