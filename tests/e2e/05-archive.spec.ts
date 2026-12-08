import { expect, test } from "@playwright/test";

import {
	createFolder,
	createTextFile,
	ensureLoggedIn,
	menuAction,
	openContextMenu,
	openFolder,
} from "./helpers";

test.describe
	.serial("压缩与解压", () => {
		test.beforeEach(async ({ page }) => {
			await ensureLoggedIn(page);
		});

		test("文件夹压缩为 ZIP 并可解压到新文件夹", async ({ page }) => {
			const folder = `E2E 压缩 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);
			await createTextFile(page, "压缩内容.txt", "压缩任务测试内容");

			await openContextMenu(page, "压缩内容.txt");
			await menuAction(page, "压缩为 ZIP");
			await expect(page.getByText("已开始后台压缩")).toBeVisible();

			await expect(page.getByText("压缩完成")).toBeVisible({ timeout: 60_000 });
			const zipRow = page.getByLabel("文件列表").getByText(/archive-\d+\.zip/);
			await expect(zipRow).toBeVisible({ timeout: 20_000 });
			const zipName = (await zipRow.textContent())?.trim() ?? "";
			expect(zipName).toMatch(/archive-\d+\.zip/);

			const downloadPromise = page.waitForEvent("download");
			await page
				.getByRole("button", { name: `${zipName} 的操作` })
				.first()
				.click();
			await page.getByRole("menuitem", { name: "下载", exact: true }).click();
			const download = await downloadPromise;
			const path = await download.path();
			expect(path).toBeTruthy();
			const fs = await import("node:fs");
			const buffer = fs.readFileSync(path as string);
			expect(buffer.subarray(0, 2).toString()).toBe("PK");

			await openContextMenu(page, zipName);
			await menuAction(page, "解压到新文件夹");
			await expect(page.getByText("已开始后台解压")).toBeVisible();
			await expect(page.getByText("解压完成")).toBeVisible({ timeout: 60_000 });

			const extracted = zipName.replace(/\.zip$/i, "");
			const extractedRow = page
				.getByLabel("文件列表")
				.getByText(extracted, { exact: true });
			await expect(extractedRow).toBeVisible({ timeout: 20_000 });
			await extractedRow.dblclick();
			await expect(
				page.getByLabel("文件列表").getByText("压缩内容.txt", { exact: true }),
			).toBeVisible({ timeout: 20_000 });
		});
	});
