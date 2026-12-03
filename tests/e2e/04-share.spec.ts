import { expect, test } from "@playwright/test";

import {
	createFolder,
	createTextFile,
	ensureLoggedIn,
	menuAction,
	openContextMenu,
	openFolder,
} from "./helpers";

async function shareCurrentNode(
	page: Parameters<typeof ensureLoggedIn>[0],
	name: string,
	password?: string,
) {
	await openContextMenu(page, name);
	await menuAction(page, "分享");
	await expect(page.getByRole("heading", { name: /分享「/ })).toBeVisible();
	if (password) {
		await page.getByLabel("访问密码").fill(password);
	}
	await page.getByRole("button", { name: "创建分享链接" }).click();
	await expect(page.getByText("链接已就绪")).toBeVisible();
	const url = await page.getByLabel("分享链接").inputValue();
	await page.getByRole("button", { name: "完成" }).click();
	expect(url).toContain("/s/");
	return url;
}

test.describe
	.serial("分享", () => {
		test.beforeEach(async ({ page }) => {
			await ensureLoggedIn(page);
		});

		test("可选自定义天数有效期", async ({ page }) => {
			const folder = `E2E 自定义 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);
			await createTextFile(page, "自定义分享.txt", "自定义有效期");
			await openContextMenu(page, "自定义分享.txt");
			await menuAction(page, "分享");
			await expect(page.getByRole("heading", { name: /分享「/ })).toBeVisible();
			await page
				.getByRole("dialog")
				.getByRole("button", { name: /链接有效期/ })
				.click();
			await page.getByRole("option", { name: "自定义天数" }).click();
			await page.getByLabel("有效期天数").fill("3");
			await page.getByRole("button", { name: "创建分享链接" }).click();
			await expect(page.getByText(/有效期至/)).toBeVisible();
			await page.getByRole("button", { name: "完成" }).click();
		});

		test("文件分享链接可匿名预览和下载", async ({ page, browser }) => {
			const folder = `E2E 分享 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);
			await createTextFile(page, "分享文档.txt", "分享内容：只读访问");
			const url = await shareCurrentNode(page, "分享文档.txt");

			const guest = await browser.newContext();
			const guestPage = await guest.newPage();
			await guestPage.goto(url);
			await expect(
				guestPage.getByRole("heading", { name: "分享文档.txt" }),
			).toBeVisible();
			await expect(guestPage.getByText("共享文件")).toBeVisible();

			await guestPage.getByRole("button", { name: "预览" }).click();
			await expect(guestPage.getByText("分享内容：只读访问")).toBeVisible({
				timeout: 20_000,
			});
			await guestPage.keyboard.press("Escape");

			const downloadPromise = guestPage.waitForEvent("download");
			await guestPage.getByRole("button", { name: "下载" }).click();
			const download = await downloadPromise;
			expect(download.suggestedFilename()).toContain("分享文档.txt");

			// 分享页不应泄露管理员邮箱或存储键
			const html = await guestPage.content();
			expect(html).not.toContain("cyx.emw@qq.com");
			expect(html).not.toContain("objectKey");
			await guest.close();
		});

		test("文件夹分享支持密码、目录浏览与 ZIP 下载", async ({
			page,
			browser,
		}) => {
			const folder = `E2E 分享夹 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);
			await createTextFile(page, "夹内文件.txt", "文件夹分享内容");
			await page.goto("/files");
			const url = await shareCurrentNode(page, folder, "sharepass123");

			const guest = await browser.newContext();
			const guestPage = await guest.newPage();
			await guestPage.goto(url);
			await expect(guestPage.getByText("该分享受密码保护")).toBeVisible();

			await guestPage.getByLabel("访问密码").fill("wrongpass");
			await guestPage
				.getByRole("button", { name: "解锁", exact: true })
				.click();
			await expect(guestPage.getByText("分享密码不正确")).toBeVisible();

			await guestPage.getByLabel("访问密码").fill("sharepass123");
			await guestPage
				.getByRole("button", { name: "解锁", exact: true })
				.click();
			await expect(guestPage.getByText("夹内文件.txt")).toBeVisible({
				timeout: 20_000,
			});

			const token = url.split("/s/")[1] as string;
			const zipResponse = await guest.request.get(
				`http://localhost:3000/data/shares/${encodeURIComponent(token)}/zip`,
			);
			expect(zipResponse.status()).toBe(200);
			const zipBody = await zipResponse.body();
			expect(zipBody.subarray(0, 2).toString()).toBe("PK");

			// 未授权请求不能读取分享内容
			const anonymous = await browser.newContext();
			const forbidden = await anonymous.request.get(
				`http://localhost:3000/data/shares/${encodeURIComponent(token)}/zip`,
			);
			expect(forbidden.status()).toBe(403);
			await anonymous.close();
			await guest.close();
		});

		test("分享管理可修改有效期并撤销后立即失效", async ({ page, browser }) => {
			const folder = `E2E 撤销 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);
			await createTextFile(page, "撤销文件.txt", "撤销测试");
			const url = await shareCurrentNode(page, "撤销文件.txt");

			await page.goto("/shares");
			const row = page.getByRole("row", { name: /撤销文件\.txt/ });
			await expect(row).toBeVisible();
			await expect(page.getByText("有效").first()).toBeVisible();

			await row.getByLabel("修改分享设置").click();
			await expect(
				page.getByRole("heading", { name: "修改分享设置" }),
			).toBeVisible();
			await page.getByRole("button", { name: "保存设置" }).click();
			await expect(page.getByText("分享设置已更新")).toBeVisible();

			await row.getByLabel("撤销分享").click();
			await page.getByRole("button", { name: "撤销", exact: true }).click();
			await expect(page.getByText("分享已撤销")).toBeVisible();

			const guest = await browser.newContext();
			const guestPage = await guest.newPage();
			await guestPage.goto(url);
			await expect(guestPage.getByText("分享不可用")).toBeVisible();
			await guest.close();
		});

		test("删除源文件后分享立即失效", async ({ page, browser }) => {
			const folder = `E2E 删除分享 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);
			await createTextFile(page, "会被删除.txt", "删除后分享失效");
			const url = await shareCurrentNode(page, "会被删除.txt");

			await openContextMenu(page, "会被删除.txt");
			await menuAction(page, "删除");
			await page
				.getByRole("dialog")
				.getByRole("button", { name: "移入回收站" })
				.click();

			const guest = await browser.newContext();
			const guestPage = await guest.newPage();
			await guestPage.goto(url);
			await expect(guestPage.getByText("分享不可用")).toBeVisible();
			await guest.close();
		});
	});
