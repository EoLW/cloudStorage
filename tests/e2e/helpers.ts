import { expect, type Page } from "@playwright/test";

export const API_URL = process.env.E2E_API_URL ?? "http://localhost:3000";
export const WEB_URL = process.env.E2E_WEB_URL ?? "http://localhost:3001";

export const FOUNDER = {
	username: "endmyworld",
	initialPassword: "E2eReset12345",
	password: "E2ePass12345",
};

export async function login(page: Page, password = FOUNDER.password) {
	await page.goto("/login");
	await expect(page.getByLabel("用户名或邮箱")).toBeVisible();
	await page.getByLabel("用户名或邮箱").fill(FOUNDER.username);
	await page.getByLabel("密码", { exact: true }).fill(password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
}

export async function loginAndSettle(page: Page) {
	await login(page);
	await page.waitForURL(/\/(files|change-password)/);
}

export async function openContextMenu(page: Page, name: string) {
	const more = page.getByRole("button", { name: `${name} 的操作` }).first();
	if (await more.isVisible().catch(() => false)) {
		await more.click();
	} else {
		await page
			.getByText(name, { exact: true })
			.first()
			.click({ button: "right" });
	}
	await expect(page.getByRole("menu", { name: "文件操作" })).toBeVisible();
}

export async function menuAction(page: Page, label: string | RegExp) {
	await page
		.getByRole("menu", { name: "文件操作" })
		.getByRole("menuitem", { name: label })
		.click();
}

export async function ensureLoggedIn(page: Page) {
	await page.goto("/login?next=%2Ffiles");
	await page.getByLabel("用户名或邮箱").fill(FOUNDER.username);
	await page.getByLabel("密码", { exact: true }).fill(FOUNDER.password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
	await page.waitForTimeout(1200);
	if (
		await page
			.getByText("用户名或密码错误")
			.isVisible()
			.catch(() => false)
	) {
		await page
			.getByLabel("密码", { exact: true })
			.fill(FOUNDER.initialPassword);
		await page.getByRole("button", { name: "登录", exact: true }).click();
		await page.waitForTimeout(1200);
	}
	if (page.url().includes("/change-password")) {
		await page.getByLabel("当前密码").fill(FOUNDER.initialPassword);
		await page.getByLabel("新密码", { exact: true }).fill(FOUNDER.password);
		await page.getByLabel("确认新密码").fill(FOUNDER.password);
		await page.getByRole("button", { name: "保存新密码" }).click();
	}
	await page.waitForURL(/\/files/, { timeout: 30_000 });
}

export async function blankContextMenu(page: Page) {
	await page
		.getByLabel("文件列表")
		.click({ button: "right", position: { x: 5, y: 5 } });
	await expect(page.getByRole("menu", { name: "文件操作" })).toBeVisible();
}

export async function createFolder(page: Page, name: string) {
	await blankContextMenu(page);
	await page.getByRole("menuitem", { name: "新建文件夹" }).click();
	await page.getByLabel("文件夹名称").fill(name);
	await page.getByRole("button", { name: "确定" }).click();
	await expect(page.getByText(name, { exact: true })).toBeVisible();
}

export async function createTextFile(
	page: Page,
	name: string,
	content: string,
) {
	await blankContextMenu(page);
	await page.getByRole("menuitem", { name: "新建文本文件" }).click();
	await page.getByLabel("文件名").fill(name);
	await page.getByLabel("初始内容（可选）").fill(content);
	await page.getByRole("button", { name: "创建文件" }).click();
	await expect(page.getByText(name, { exact: true })).toBeVisible();
}

export async function openFolder(page: Page, name: string) {
	await page
		.getByRole("button", { name: new RegExp(name) })
		.first()
		.dblclick();
	await page.waitForURL(/folder=/);
	await expect(page.getByRole("heading", { name: name })).toBeVisible({
		timeout: 15_000,
	});
}

export async function confirmDialog(page: Page, label: string) {
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: label, exact: true }).click();
}
