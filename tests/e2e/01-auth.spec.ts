import { expect, test } from "@playwright/test";

import { FOUNDER, login } from "./helpers";

test.describe("认证与首登改密", () => {
	test("没有注册入口，默认密码强制改密后可进入文件空间", async ({ page }) => {
		await page.goto("/login");
		await expect(page.getByText("登录管理中心")).toBeVisible();
		await expect(page.getByText("注册")).toHaveCount(0);

		await login(page, FOUNDER.initialPassword);
		await page.waitForURL("**/change-password");
		await expect(page.getByText("请先修改初始密码")).toBeVisible();

		await page.getByLabel("当前密码").fill(FOUNDER.initialPassword);
		await page.getByLabel("新密码", { exact: true }).fill(FOUNDER.password);
		await page.getByLabel("确认新密码").fill(FOUNDER.password);
		await page.getByRole("button", { name: "保存新密码" }).click();

		await page.waitForURL("**/files");
		await expect(page.getByRole("heading", { name: "全部文件" })).toBeVisible();
		await expect(
			page.getByRole("navigation", { name: "主导航" }),
		).toBeVisible();
	});

	test("已登录会话可恢复并保持主题切换", async ({ page }) => {
		await page.goto("/login");
		await login(page);
		await page.waitForURL("**/files");

		await page.reload();
		await expect(page.getByRole("heading", { name: "全部文件" })).toBeVisible();

		const themeButton = page.getByRole("button", { name: "切换主题" });
		await expect(themeButton).toBeVisible();
		const before = await page.locator("html").getAttribute("class");
		await themeButton.click();
		await page.getByRole("menuitem", { name: "深色" }).click();
		await expect
			.poll(async () => page.locator("html").getAttribute("class"), {
				timeout: 10_000,
			})
			.toContain("dark");
		await themeButton.click();
		await page.getByRole("menuitem", { name: "浅色" }).click();
		await expect
			.poll(async () => page.locator("html").getAttribute("class"), {
				timeout: 10_000,
			})
			.not.toContain("dark");
		expect(before).toBeTruthy();
	});
});
