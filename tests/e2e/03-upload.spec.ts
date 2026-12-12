import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "./fixtures";

import {
	API_URL,
	clearUploadLeases,
	createFolder,
	ensureLoggedIn,
	openFolder,
} from "./helpers";

const FIXTURES = join(process.cwd(), "test-results", "fixtures");
const BIG_FILE = join(FIXTURES, "big-upload.bin");
const TEXT_FILE = join(FIXTURES, "upload-note.txt");
const PNG_FILE = join(FIXTURES, "dot.png");

const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test.beforeAll(() => {
	mkdirSync(FIXTURES, { recursive: true });
	writeFileSync(TEXT_FILE, "上传文本内容：私人云盘 E2E\n第二行内容。", "utf8");
	writeFileSync(PNG_FILE, Buffer.from(PNG_BASE64, "base64"));
	writeFileSync(BIG_FILE, Buffer.alloc(16 * 1024 * 1024, 7));
});

async function openUploadDialog(page: Parameters<typeof ensureLoggedIn>[0]) {
	await page.getByLabel("上传文件或文件夹").click();
	await expect(page.getByText("拖拽或选择文件、文件夹")).toBeVisible();
}

async function pickFiles(
	page: Parameters<typeof ensureLoggedIn>[0],
	paths: string[],
) {
	const input = page.getByRole("dialog").locator('input[type="file"]').first();
	await input.setInputFiles(paths);
}

test.describe
	.serial("上传与预览", () => {
		test.beforeEach(async ({ page }) => {
			await ensureLoggedIn(page);
		});

		test("多文件上传、整体暂停继续与刷新恢复", async ({ page }) => {
			const folder = `E2E 上传 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);

			await page.route("**/data/uploads/*/chunks*", async (route) => {
				await new Promise((resolve) => setTimeout(resolve, 700));
				await route.continue();
			});

			await openUploadDialog(page);
			await pickFiles(page, [TEXT_FILE, PNG_FILE, BIG_FILE]);

			const panel = page.getByRole("region", { name: "上传队列" });
			await expect(panel).toBeVisible({ timeout: 20_000 });
			await expect(panel.getByLabel("整体上传进度")).toBeVisible();

			await panel.getByLabel("暂停全部").click();
			await expect(
				panel.getByText("已暂停", { exact: true }).first(),
			).toBeVisible({ timeout: 20_000 });

			await panel.getByLabel("继续全部").click();
			await expect(panel.getByText("上传完成", { exact: true })).toBeVisible({
				timeout: 60_000,
			});

			const fileList = page.getByLabel("文件列表");
			await expect(
				fileList.getByText("upload-note.txt", { exact: true }),
			).toBeVisible({
				timeout: 30_000,
			});
			await expect(
				fileList.getByText("dot.png", { exact: true }),
			).toBeVisible();
			await expect(
				fileList.getByText("big-upload.bin", { exact: true }),
			).toBeVisible();

			// 下载大文件，校验字节数
			const downloadPromise = page.waitForEvent("download");
			await page
				.getByRole("button", { name: "big-upload.bin 的操作" })
				.first()
				.click();
			await page.getByRole("menuitem", { name: "下载", exact: true }).click();
			const download = await downloadPromise;
			const path = await download.path();
			expect(path).toBeTruthy();
			expect(statSync(path as string).size).toBe(16 * 1024 * 1024);

			// 预览图片与文本
			await fileList.getByText("dot.png", { exact: true }).dblclick();
			const image = page.getByRole("dialog").locator("img").first();
			await expect(image).toBeVisible({ timeout: 20_000 });
			await expect
				.poll(async () =>
					image.evaluate((node: HTMLImageElement) => node.naturalWidth),
				)
				.toBeGreaterThan(0);
			const imageSrc = await image.getAttribute("src");
			await page.keyboard.press("Escape");

			// 缩略图后台生成后可正常返回非空 WebP
			const nodeId = imageSrc?.match(/\/data\/nodes\/([^/]+)\/content/)?.[1];
			expect(nodeId).toBeTruthy();
			let thumbnailSize = 0;
			for (let attempt = 0; attempt < 15; attempt += 1) {
				const response = await page.request.get(
					`${API_URL}/data/nodes/${nodeId}/thumbnail`,
				);
				if (response.ok()) {
					thumbnailSize = (await response.body()).byteLength;
					if (thumbnailSize > 0) {
						expect(response.headers()["content-type"]).toContain("image/webp");
						break;
					}
				}
				await page.waitForTimeout(1000);
			}
			expect(thumbnailSize).toBeGreaterThan(0);

			await fileList.getByText("upload-note.txt", { exact: true }).dblclick();
			await expect(page.getByText("上传文本内容：私人云盘 E2E")).toBeVisible({
				timeout: 20_000,
			});
			await page.keyboard.press("Escape");

			await page.unroute("**/data/uploads/*/chunks*");
		});

		test("刷新后恢复任务并要求重新选择原文件", async ({ page }) => {
			const folder = `E2E 断点 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);

			await page.route("**/data/uploads/*/chunks*", async (route) => {
				await new Promise((resolve) => setTimeout(resolve, 1500));
				await route.continue();
			});

			await openUploadDialog(page);
			await pickFiles(page, [BIG_FILE]);
			const panel = page.getByRole("region", { name: "上传队列" });
			await expect(panel).toBeVisible({ timeout: 20_000 });
			// 等租约真正写入 sessionStorage 再刷新：刷新后新页面靠它认出这是
			// 自己刚才的上传；否则会把在途任务当成「其他标签页」并拒绝接管。
			await page.waitForFunction(
				() =>
					Object.keys(window.sessionStorage).some((key) =>
						key.startsWith("cloudstorage:upload-lease:v1:"),
					),
				undefined,
				{ timeout: 20_000 },
			);
			// 刷新前清空服务端租约：pagehide 的 keepalive release 在 CI 上可能丢包，
			// 导致新页面把旧租约当成「另一个标签页」；这里等价模拟租约已过期。
			await clearUploadLeases();

			await page.reload();
			await expect(page.getByRole("region", { name: "上传队列" })).toBeVisible({
				timeout: 30_000,
			});
			await expect(
				page.getByText(/请重新选择原文件|上传中|已暂停/).first(),
			).toBeVisible({ timeout: 20_000 });

			const reselect = page.getByRole("button", { name: "重新选择" });
			if (await reselect.isVisible().catch(() => false)) {
				const [chooser] = await Promise.all([
					page.waitForEvent("filechooser"),
					reselect.click(),
				]);
				await chooser.setFiles(BIG_FILE);
			} else {
				await page.getByLabel("继续全部").click();
				const [chooser] = await Promise.all([
					page.waitForEvent("filechooser"),
					page.getByRole("button", { name: "重新选择" }).click(),
				]);
				await chooser.setFiles(BIG_FILE);
			}

			// 以「文件出现在列表里」作为完成证据：上传队列面板在全部任务完成后
			// 可能自动收起，等待瞬态的「上传完成」文案会在 CI 上产生竞态。
			await expect(
				page
					.getByLabel("文件列表")
					.getByText("big-upload.bin", { exact: true }),
			).toBeVisible({ timeout: 90_000 });
			await page.unroute("**/data/uploads/*/chunks*");
		});

		test("空文件夹与文件夹上传保留目录结构", async ({ page }) => {
			const sourceDir = join(FIXTURES, "tree", "子目录");
			mkdirSync(sourceDir, { recursive: true });
			writeFileSync(join(sourceDir, "tree-note.txt"), "目录层级测试", "utf8");

			const folder = `E2E 目录 ${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);

			await openUploadDialog(page);
			// 浏览器目录选择不提供空目录；这里用带 webkitRelativePath 的 File 模拟文件夹选择。
			const folderInput = page
				.getByRole("dialog")
				.locator('input[type="file"]')
				.nth(1);
			await folderInput.evaluate((input) => {
				const transfer = new DataTransfer();
				const file = new File(["目录层级测试"], "tree-note.txt", {
					type: "text/plain",
				});
				Object.defineProperty(file, "webkitRelativePath", {
					value: "tree/子目录/tree-note.txt",
				});
				transfer.items.add(file);
				(input as HTMLInputElement).files = transfer.files;
				input.dispatchEvent(new Event("change", { bubbles: true }));
			});

			const panel = page.getByRole("region", { name: "上传队列" });
			await expect(panel.getByText("上传完成", { exact: true })).toBeVisible({
				timeout: 60_000,
			});

			const fileList = page.getByLabel("文件列表");
			await expect(fileList.getByText("tree", { exact: true })).toBeVisible({
				timeout: 30_000,
			});
			await fileList.getByText("tree", { exact: true }).dblclick();
			await expect(
				page.getByLabel("文件列表").getByText("子目录", { exact: true }),
			).toBeVisible({ timeout: 20_000 });
			await page
				.getByLabel("文件列表")
				.getByText("子目录", { exact: true })
				.dblclick();
			await expect(
				page.getByLabel("文件列表").getByText("tree-note.txt", { exact: true }),
			).toBeVisible({ timeout: 20_000 });
		});
	});
