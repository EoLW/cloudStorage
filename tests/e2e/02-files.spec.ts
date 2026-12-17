import { expect, test } from "./fixtures";

import {
	blankContextMenu,
	confirmDialog,
	createFolder,
	createTextFile,
	ensureLoggedIn,
	menuAction,
	openContextMenu,
	openFolder,
} from "./helpers";

test.describe
	.serial("文件管理器", () => {
		test.beforeEach(async ({ page }) => {
			await ensureLoggedIn(page);
		});

		test("创建、预览、重命名、收藏、搜索与移动复制", async ({ page }) => {
			const renamedFile = `说明-改名-${Date.now()}.txt`;
			const folder = `E2E 资料 ${Date.now()}`;
			const archive = `E2E 归档 ${Date.now()}`;

			await createFolder(page, folder);
			await createFolder(page, archive);

			await openFolder(page, folder);
			await createTextFile(page, "说明.txt", "这是 E2E 文本内容");

			// 预览
			await page.getByText("说明.txt", { exact: true }).dblclick();
			await expect(page.getByText("这是 E2E 文本内容")).toBeVisible({
				timeout: 15_000,
			});
			await page.keyboard.press("Escape");

			// 重命名
			await openContextMenu(page, "说明.txt");
			await menuAction(page, "重命名");
			await page.getByLabel("新名称").fill(renamedFile);
			await page.getByRole("button", { name: "确定" }).click();
			await expect(page.getByText(renamedFile, { exact: true })).toBeVisible();

			// 收藏
			await openContextMenu(page, renamedFile);
			await menuAction(page, "收藏");
			await expect(page.getByText("已加入收藏", { exact: true })).toBeVisible();
			await page.goto("/favorites");
			await expect(page.getByText(renamedFile, { exact: true })).toBeVisible();

			// 搜索
			await page.goto("/files");
			await page.getByLabel("搜索文件").first().fill("改名");
			await page.getByLabel("搜索文件").first().press("Enter");
			await page.waitForURL(/\/search\?/);
			await expect(page.getByText(renamedFile, { exact: true })).toBeVisible();

			// 移动到归档文件夹
			await page.goto("/files");
			await openFolder(page, folder);
			await openContextMenu(page, renamedFile);
			await menuAction(page, "移动到");
			const picker = page.getByRole("dialog");
			await picker.getByRole("button", { name: new RegExp(archive) }).click();
			await picker.getByRole("button", { name: "移到这里" }).click();
			await expect(page.getByText(renamedFile, { exact: true })).toHaveCount(0);

			await page.goto("/files");
			await openFolder(page, archive);
			await expect(page.getByText(renamedFile, { exact: true })).toBeVisible();

			// 复制回根目录
			await openContextMenu(page, renamedFile);
			await menuAction(page, "复制");
			const copyPicker = page.getByRole("dialog");
			await copyPicker.getByRole("button", { name: "复制到这里" }).click();
			await expect(
				page.getByText("已复制 1 项", { exact: true }),
			).toBeVisible();
			await page.goto("/files");
			await expect(page.getByText(renamedFile, { exact: true })).toBeVisible();

			// 下载
			const downloadPromise = page.waitForEvent("download");
			await openContextMenu(page, renamedFile);
			await menuAction(page, /下载/);
			const download = await downloadPromise;
			expect(download.suggestedFilename()).toContain(renamedFile);

			// 批量选择与全选
			await page.goto("/files");
			await expect(page.getByText(renamedFile, { exact: true })).toBeVisible();
			const selectAll = page.getByLabel("全选当前列表");
			await expect(selectAll).toBeEnabled();
			await selectAll.check();
			await expect(page.getByText(/已选 \d+ 项/)).toBeVisible();
			await selectAll.uncheck();
			await expect(page.getByText(/已选 \d+ 项/)).toHaveCount(0);
		});

		test("删除、回收站恢复与永久删除", async ({ page }) => {
			const folder = `E2E 回收 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);
			await createTextFile(page, "待删除.txt", "回收站测试");

			await openContextMenu(page, "待删除.txt");
			await menuAction(page, "删除");
			await confirmDialog(page, "移入回收站");
			await expect(page.getByText("待删除.txt", { exact: true })).toHaveCount(
				0,
			);

			await page.goto("/trash");
			await expect(page.getByText("待删除.txt", { exact: true })).toBeVisible();
			await page
				.getByRole("button", { name: "恢复", exact: true })
				.first()
				.click();
			await expect(page.getByText("待删除.txt", { exact: true })).toHaveCount(
				0,
			);

			await page.goto("/files");
			await openFolder(page, folder);
			await expect(page.getByText("待删除.txt", { exact: true })).toBeVisible();

			await openContextMenu(page, "待删除.txt");
			await menuAction(page, "删除");
			await confirmDialog(page, "移入回收站");

			await page.goto("/trash");
			await page.getByRole("button", { name: "永久删除" }).first().click();
			await confirmDialog(page, "永久删除");
			await expect(page.getByText("待删除.txt", { exact: true })).toHaveCount(
				0,
			);
		});

		test("同名冲突自动追加后缀并支持文本文件搜索回收站", async ({ page }) => {
			const name = `E2E 同名 ${Date.now()}`;
			await createFolder(page, name);
			await page.goto("/files");
			await openContextMenu(page, name);
			await menuAction(page, "删除");
			await confirmDialog(page, "移入回收站");
			await createFolder(page, name);

			await page.goto("/trash");
			await page.getByLabel("搜索回收站").fill(name);
			await page.getByLabel("搜索回收站").press("Enter");
			await page
				.getByRole("button", { name: "恢复", exact: true })
				.first()
				.click();
			await expect(page.getByText("恢复遇到冲突")).toBeVisible();
			await page.getByRole("button", { name: "追加后缀恢复" }).click();
			await page.goto("/files");
			await expect(
				page.getByText(`${name} (1)`, { exact: true }),
			).toBeVisible();
		});

		test("右键空白处菜单包含新建与上传", async ({ page }) => {
			await page.goto("/files");
			await blankContextMenu(page);
			const menu = page.getByRole("menu", { name: "文件操作" });
			await expect(menu.getByRole("menuitem")).toHaveCount(2);
			await expect(
				menu.getByRole("menuitem", { name: "新建文件夹" }),
			).toBeVisible();
			await expect(
				menu.getByRole("menuitem", { name: "上传文件到此处" }),
			).toBeVisible();
			await page.keyboard.press("Escape");
		});
	});
