import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures";

import {
	createFolder,
	ensureLoggedIn,
	openFolder,
	readUploadTask,
	rpc,
	uploadFileViaInput,
} from "./helpers";

const FIXTURES = join(
	process.cwd(),
	"test-results",
	"fixtures",
	"upload-recovery",
);
const MULTI_CHUNK_NAME = "recovery-5mb.bin";
const MULTI_CHUNK_FILE = join(FIXTURES, MULTI_CHUNK_NAME);
const OVERSIZE_NAME = "recovery-oversize.bin";
const OVERSIZE_FILE = join(FIXTURES, OVERSIZE_NAME);
const MULTI_CHUNK_SIZE = 5 * 1024 * 1024;
const OVERSIZE_SIZE = 1024 * 1024 + 512 * 1024;
const CHUNK_ROUTE = "**/data/uploads/*/chunks*";
const LEASE_HEADER = "x-upload-lease";
const LEASE_LOST_STATUS = 403;
const OFFSET_CONFLICT_STATUS = 409;
/** 原始 JSON 错误的特征片段：任何用户可见文案都不应包含它。 */
const RAW_JSON_FRAGMENT = '{"error"';

test.beforeAll(() => {
	mkdirSync(FIXTURES, { recursive: true });
	// 5MB 文件按 4MB 分片，保证真的走多分片链路。
	writeFileSync(MULTI_CHUNK_FILE, Buffer.alloc(MULTI_CHUNK_SIZE, 3));
	// 配额用例限制 1MB 后用它触发「文件大小超过系统限制」。
	writeFileSync(OVERSIZE_FILE, Buffer.alloc(OVERSIZE_SIZE, 5));
});

/** 从真实分片请求里抓任务 id、偏移序列与分片响应状态。 */
function captureUploadTask(page: Page) {
	const chunkOffsets: number[] = [];
	const chunkStatuses: number[] = [];
	let taskId: string | null = null;

	page.on("request", (request) => {
		const url = new URL(request.url());
		const match = url.pathname.match(/\/data\/uploads\/([^/]+)\/chunks/);
		if (!match) {
			return;
		}
		taskId = taskId ?? match[1] ?? null;
		const offset = Number(url.searchParams.get("offset"));
		if (Number.isFinite(offset)) {
			chunkOffsets.push(offset);
		}
	});
	page.on("response", (response) => {
		if (
			!/\/data\/uploads\/[^/]+\/chunks/.test(new URL(response.url()).pathname)
		) {
			return;
		}
		chunkStatuses.push(response.status());
	});

	return {
		chunkOffsets,
		chunkStatuses,
		async taskId(): Promise<string> {
			await expect
				.poll(() => taskId, {
					timeout: 30_000,
					message: "未捕获到真实分片请求",
				})
				.not.toBeNull();
			return taskId as string;
		},
	};
}

async function uploadIntoNewFolder(page: Page, prefix: string) {
	const folder = `${prefix} ${Date.now()}`;
	await createFolder(page, folder);
	await openFolder(page, folder);
}

async function expectNoRawJson(page: Page) {
	// biome-ignore lint/performance/useDomNodeTextContent: body 的 textContent 会包含内联脚本与 RSC 载荷，只有可见文本才能判断界面是否泄漏原始 JSON
	const text = await page.locator("body").innerText();
	expect(text).not.toContain(RAW_JSON_FRAGMENT);
}

/** 失败任务在服务端仍是 uploading：用界面上的停止按钮收尾，避免后续用例恢复出幽灵队列项。 */
async function stopFailedUpload(page: Page) {
	const panel = page.getByRole("region", { name: "上传队列" });
	await panel.getByLabel("停止并移除任务").click();
	await expect(panel).toHaveCount(0, { timeout: 15_000 });
}

type ChunkFailure = "lease-lost" | "offset-conflict";

/**
 * 在真实分片请求上注入失败：请求体原样转发，浏览器拿到的是服务端真实生成的错误体。
 * - lease-lost：丢弃 x-upload-lease 头，服务端按租约失效拒绝；
 * - offset-conflict：把 offset 改大 1，服务端按偏移错位拒绝。
 * always=false 只让第一个分片失败，always=true 让所有分片都失败。
 */
async function injectChunkFailure(
	page: Page,
	failure: ChunkFailure,
	options: { always: boolean },
) {
	let injected = false;
	await page.route(CHUNK_ROUTE, async (route) => {
		if (injected && !options.always) {
			await route.continue();
			return;
		}
		injected = true;
		if (failure === "lease-lost") {
			const headers = { ...route.request().headers() };
			delete headers[LEASE_HEADER];
			await route.continue({ headers });
			return;
		}
		const url = new URL(route.request().url());
		const offset = Number(url.searchParams.get("offset") ?? "0");
		url.searchParams.set("offset", String(offset + 1));
		await route.continue({ url: url.toString() });
	});
	return {
		get injected() {
			return injected;
		},
	};
}

test.describe
	.serial("上传真实链路与失败恢复", () => {
		test.beforeEach(async ({ page }) => {
			await ensureLoggedIn(page);
		});

		test("创建 → 分片 → 完成：状态与字节数正确，且无「处理中」标签", async ({
			page,
		}) => {
			const upload = captureUploadTask(page);
			await uploadIntoNewFolder(page, "E2E 真实链路");
			await uploadFileViaInput(page, MULTI_CHUNK_FILE);

			const panel = page.getByRole("region", { name: "上传队列" });
			await expect(panel.getByText("上传完成", { exact: true })).toBeVisible({
				timeout: 60_000,
			});
			await expect(
				page
					.getByLabel("文件列表")
					.getByText(MULTI_CHUNK_NAME, { exact: true }),
			).toBeVisible({ timeout: 30_000 });

			const id = await upload.taskId();
			const task = await readUploadTask(page, id);
			expect(task.status).toBe("completed");
			expect(task.size).toBe(MULTI_CHUNK_SIZE);
			expect(task.uploadedBytes).toBe(MULTI_CHUNK_SIZE);
			expect(task.chunkSize).toBe(4 * 1024 * 1024);
			// 至少两个不同偏移才算真的走了多分片。
			expect(new Set(upload.chunkOffsets).size).toBeGreaterThanOrEqual(2);
			expect(upload.chunkStatuses.every((status) => status === 200)).toBe(true);

			// 工单 07 删除的「处理中」状态不应再出现在界面上。
			await expect(page.getByText("处理中")).toHaveCount(0);
			await expectNoRawJson(page);
		});

		test("租约失效：首个分片丢失租约头后重取租约并完成", async ({ page }) => {
			const upload = captureUploadTask(page);
			await uploadIntoNewFolder(page, "E2E 租约恢复");
			const injection = await injectChunkFailure(page, "lease-lost", {
				always: false,
			});

			try {
				await uploadFileViaInput(page, MULTI_CHUNK_FILE);
				const panel = page.getByRole("region", { name: "上传队列" });
				await expect(panel.getByText("上传完成", { exact: true })).toBeVisible({
					timeout: 60_000,
				});
				expect(injection.injected).toBe(true);

				const id = await upload.taskId();
				const task = await readUploadTask(page, id);
				expect(task.status).toBe("completed");
				expect(task.size).toBe(MULTI_CHUNK_SIZE);
				expect(task.uploadedBytes).toBe(MULTI_CHUNK_SIZE);

				// 服务端确实返回过可读的 403 租约错误，且客户端重新发送了偏移 0 的分片。
				expect(upload.chunkStatuses).toContain(LEASE_LOST_STATUS);
				expect(
					upload.chunkOffsets.filter((offset) => offset === 0),
				).toHaveLength(2);
				await expectNoRawJson(page);
			} finally {
				await page.unroute(CHUNK_ROUTE);
			}
		});

		test("偏移错位：首个分片偏移被 +1 后拉任务对齐并完成", async ({ page }) => {
			const upload = captureUploadTask(page);
			await uploadIntoNewFolder(page, "E2E 偏移恢复");
			const injection = await injectChunkFailure(page, "offset-conflict", {
				always: false,
			});

			try {
				await uploadFileViaInput(page, MULTI_CHUNK_FILE);
				const panel = page.getByRole("region", { name: "上传队列" });
				await expect(panel.getByText("上传完成", { exact: true })).toBeVisible({
					timeout: 60_000,
				});
				expect(injection.injected).toBe(true);

				const id = await upload.taskId();
				const task = await readUploadTask(page, id);
				expect(task.status).toBe("completed");
				expect(task.size).toBe(MULTI_CHUNK_SIZE);
				expect(task.uploadedBytes).toBe(MULTI_CHUNK_SIZE);

				// 服务端确实返回过可读的 409 偏移错误，且客户端对齐后重新发送了偏移 0 的分片。
				expect(upload.chunkStatuses).toContain(OFFSET_CONFLICT_STATUS);
				expect(
					upload.chunkOffsets.filter((offset) => offset === 0),
				).toHaveLength(2);
				await expectNoRawJson(page);
			} finally {
				await page.unroute(CHUNK_ROUTE);
			}
		});

		test("租约恒失效：恢复预算耗尽后给出可读中文原因而非原始 JSON", async ({
			page,
		}) => {
			const upload = captureUploadTask(page);
			await uploadIntoNewFolder(page, "E2E 租约失败");
			await injectChunkFailure(page, "lease-lost", { always: true });

			try {
				await uploadFileViaInput(page, MULTI_CHUNK_FILE);
				const panel = page.getByRole("region", { name: "上传队列" });
				await expect(panel.getByText("失败", { exact: true })).toBeVisible({
					timeout: 60_000,
				});
				const reason = panel.getByText(/租约/).first();
				await expect(reason).toBeVisible({ timeout: 15_000 });
				const reasonText = await reason.textContent();
				expect(reasonText).toContain("租约");

				// 恢复预算（MAX_PART_RECOVERIES=3）耗尽：至少 4 次可读的租约错误，全部是 403。
				expect(upload.chunkStatuses.length).toBeGreaterThanOrEqual(4);
				expect(
					upload.chunkStatuses.every((status) => status === LEASE_LOST_STATUS),
				).toBe(true);
				expect(reasonText).not.toContain(RAW_JSON_FRAGMENT);
				await expectNoRawJson(page);
				await stopFailedUpload(page);
			} finally {
				await page.unroute(CHUNK_ROUTE);
			}
		});

		test("偏移恒错位：恢复预算耗尽后给出可读中文原因而非原始 JSON", async ({
			page,
		}) => {
			const upload = captureUploadTask(page);
			await uploadIntoNewFolder(page, "E2E 偏移失败");
			await injectChunkFailure(page, "offset-conflict", { always: true });

			try {
				await uploadFileViaInput(page, MULTI_CHUNK_FILE);
				const panel = page.getByRole("region", { name: "上传队列" });
				await expect(panel.getByText("失败", { exact: true })).toBeVisible({
					timeout: 60_000,
				});
				const reason = panel.getByText(/偏移/).first();
				await expect(reason).toBeVisible({ timeout: 15_000 });
				const reasonText = await reason.textContent();
				expect(reasonText).toContain("偏移");

				expect(upload.chunkStatuses.length).toBeGreaterThanOrEqual(4);
				expect(
					upload.chunkStatuses.every(
						(status) => status === OFFSET_CONFLICT_STATUS,
					),
				).toBe(true);
				expect(reasonText).not.toContain(RAW_JSON_FRAGMENT);
				await expectNoRawJson(page);
				await stopFailedUpload(page);
			} finally {
				await page.unroute(CHUNK_ROUTE);
			}
		});

		test("配额超限：超过上限的文件给出可读提示且不落原始 JSON", async ({
			page,
		}) => {
			const settings = await rpc<{
				quota: { maxFileSizeBytes: number | null };
			}>(page, "/settings/get");
			const originalMaxFileSizeBytes = settings.quota.maxFileSizeBytes;
			try {
				await rpc(page, "/settings/updateQuota", {
					maxFileSizeBytes: 1024 * 1024,
				});
				await uploadIntoNewFolder(page, "E2E 配额限制");
				await uploadFileViaInput(page, OVERSIZE_FILE);

				await expect(
					page.getByText(/文件大小超过系统限制/).first(),
				).toBeVisible({ timeout: 20_000 });
				await expectNoRawJson(page);
			} finally {
				// 配额是全局设置：无论用例成败都要恢复原值。
				await rpc(page, "/settings/updateQuota", {
					maxFileSizeBytes: originalMaxFileSizeBytes ?? null,
				});
			}

			const restored = await rpc<{
				quota: { maxFileSizeBytes: number | null };
			}>(page, "/settings/get");
			expect(restored.quota.maxFileSizeBytes).toBe(
				originalMaxFileSizeBytes ?? null,
			);
		});
	});
