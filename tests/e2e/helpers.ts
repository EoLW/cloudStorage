import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, type Page, type Request } from "@playwright/test";
import pg from "pg";

import { loadRootEnv } from "./root-env";

loadRootEnv(process.cwd());

export const WEB_URL = process.env.E2E_WEB_URL ?? "http://127.0.0.1:3001";
export const API_URL = process.env.E2E_API_URL ?? `${WEB_URL}/api`;
export const DIRECT_API_URL =
	process.env.E2E_DIRECT_API_URL ?? "http://127.0.0.1:3000";

export const FOUNDER = {
	username: "endmyworld",
	email: "cyx.emw@qq.com",
	initialPassword: "E2eReset12345",
	password: "E2ePass12345",
};

/**
 * 清空上传任务的租约（测试辅助）。
 *
 * pagehide 时的 keepalive release 在 CI 上可能丢包，刷新后的新页面会看到
 * 旧租约并显示「另一个标签页正在上传此文件」，与刷新恢复的实际语义不符。
 * 测试在刷新前清掉租约，等价于服务端租约已过期，从而稳定覆盖恢复路径。
 */
export async function clearUploadLeases(): Promise<void> {
	const connectionString = process.env.DATABASE_URL;
	if (!connectionString) return;
	const client = new pg.Client({ connectionString });
	await client.connect();
	try {
		await client.query(
			"update upload_tasks set lease_id = null, lease_expires_at = null",
		);
	} finally {
		await client.end();
	}
}

export function apiPath(path: string): string {
	const base = API_URL.replace(/\/+$/, "");
	const suffix = path.startsWith("/") ? path : `/${path}`;
	return `${base}${suffix}`;
}

export function trackUnexpectedDirectApiRequests(page: Page) {
	const directOrigin = new URL(DIRECT_API_URL).origin;
	const webOrigin = new URL(WEB_URL).origin;
	const directRequests: string[] = [];
	const sameOriginApiRequests: string[] = [];

	const onRequest = (request: Request) => {
		const url = request.url();
		if (!url.startsWith("http://") && !url.startsWith("https://")) {
			return;
		}
		const parsed = new URL(url);
		if (!process.env.E2E_API_URL && parsed.origin === directOrigin) {
			directRequests.push(`${request.method()} ${url}`);
		}
		if (
			parsed.origin === webOrigin &&
			(parsed.pathname.startsWith("/api/rpc") ||
				parsed.pathname.startsWith("/api/data") ||
				parsed.pathname.startsWith("/api/webdav"))
		) {
			sameOriginApiRequests.push(`${request.method()} ${parsed.pathname}`);
		}
	};

	page.on("request", onRequest);

	return {
		directRequests,
		sameOriginApiRequests,
		assertNoDirectApiRequests() {
			expect(
				directRequests,
				`未配置 E2E_API_URL 时浏览器不应直连后端 ${DIRECT_API_URL}`,
			).toEqual([]);
		},
		stop() {
			page.off("request", onRequest);
		},
	};
}

/**
 * 等待客户端 hydration 完成：服务端渲染的登录按钮在 hydration 前点击会走
 * 原生表单提交（GET，把密码带进 URL），CI 冷启动时这个竞态会稳定复现。
 */
export async function waitForHydration(page: Page) {
	await page.waitForFunction(
		() => document.documentElement.dataset.hydrated === "true",
		undefined,
		{ timeout: 30_000 },
	);
}

export async function loginAs(
	page: Page,
	identifier: string,
	password: string,
) {
	await page.goto("/login");
	await waitForHydration(page);
	await expect(page.getByLabel("用户名或邮箱")).toBeVisible();
	await page.getByLabel("用户名或邮箱").fill(identifier);
	await page.getByLabel("密码", { exact: true }).fill(password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
}

export async function login(page: Page, password = FOUNDER.password) {
	await loginAs(page, FOUNDER.username, password);
}

export async function loginAndSettle(page: Page) {
	await login(page);
	await page.waitForURL(/\/(files|change-password)/);
}

export async function gotoSection(page: Page, path: string) {
	await page.goto(path);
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
	await waitForHydration(page);
	await page.getByLabel("用户名或邮箱").fill(FOUNDER.username);
	await page.getByLabel("密码", { exact: true }).fill(FOUNDER.password);
	await page.getByRole("button", { name: "登录", exact: true }).click();
	// 等登录结果明确后再判断是否需要初始密码，冷启动时页面跳转可能较慢。
	const invalid = page.getByText("用户名或密码错误");
	await expect
		.poll(
			async () => {
				if (/\/(files|change-password)/.test(new URL(page.url()).pathname))
					return true;
				return invalid.isVisible();
			},
			{ timeout: 30_000 },
		)
		.toBe(true);
	if (await invalid.isVisible()) {
		await page
			.getByLabel("密码", { exact: true })
			.fill(FOUNDER.initialPassword);
		await page.getByRole("button", { name: "登录", exact: true }).click();
		await page.waitForURL(/\/(files|change-password)/, { timeout: 30_000 });
	}
	if (page.url().includes("/change-password")) {
		await page.getByLabel("当前密码").fill(FOUNDER.initialPassword);
		await page.getByLabel("新密码", { exact: true }).fill(FOUNDER.password);
		await page.getByLabel("确认新密码").fill(FOUNDER.password);
		await page.getByRole("button", { name: "保存新密码" }).click();
	}
	await page.waitForURL(/\/files/, { timeout: 30_000 });
}

export async function loginAsFounder(page: Page) {
	await ensureLoggedIn(page);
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

export function formatTextFile(lines: string | string[]): string {
	return Array.isArray(lines) ? lines.join("\n") : lines;
}

export async function createTextFile(
	page: Page,
	name: string,
	content: string | string[],
) {
	const dir = join(
		process.cwd(),
		"test-results",
		"fixtures",
		"text",
		String(Date.now()),
	);
	mkdirSync(dir, { recursive: true });
	const filePath = join(dir, name);
	writeFileSync(filePath, formatTextFile(content), "utf8");
	await uploadFileViaInput(page, filePath);
	const panel = page.getByRole("region", { name: "上传队列" });
	await expect(panel.getByText("上传完成", { exact: true })).toBeVisible({
		timeout: 60_000,
	});
	await panel.getByLabel("清除已完成").click();
	await expect(panel).toHaveCount(0);
	await expect(
		page.getByLabel("文件列表").getByText(name, { exact: true }),
	).toBeVisible({ timeout: 30_000 });
}

export async function uploadFileViaInput(page: Page, paths: string | string[]) {
	await page.getByLabel("上传文件或文件夹").click();
	await expect(page.getByText("拖拽或选择文件、文件夹")).toBeVisible();
	const input = page.getByRole("dialog").locator('input[type="file"]').first();
	await input.setInputFiles(paths);
}

export async function openFolder(page: Page, name: string) {
	await page
		.getByRole("button", { name: new RegExp(name) })
		.first()
		.dblclick();
	await page.waitForURL(/folder=/);
	await expect(page.getByRole("heading", { name })).toBeVisible({
		timeout: 15_000,
	});
}

export async function confirmDialog(page: Page, label: string) {
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: label, exact: true }).click();
}

export type UploadTaskView = {
	id: string;
	name: string;
	status:
		| "queued"
		| "uploading"
		| "paused"
		| "resuming"
		| "completed"
		| "failed"
		| "cancelled";
	size: number;
	uploadedBytes: number;
	chunkSize: number;
	mode: "local" | "cloud";
};

/**
 * 用页面自带的登录态调用 oRPC：请求体为 `{ json }`，响应体也是 `{ json }`。
 * 只用于测试里读取或调整服务端状态，不改变被测页面的行为。
 */
export async function rpc<T>(
	page: Page,
	procedure: string,
	input: unknown = {},
): Promise<T> {
	const response = await page.request.post(apiPath(`/rpc${procedure}`), {
		headers: { "Content-Type": "application/json" },
		data: JSON.stringify({ json: input }),
	});
	if (!response.ok()) {
		throw new Error(
			`RPC ${procedure} 失败（${response.status()}）：${await response.text()}`,
		);
	}
	const body = (await response.json()) as { json: T };
	return body.json;
}

/** 经 oRPC 读取上传任务：完成后的任务不会出现在 uploads/list 里，只能按 id 取。 */
export async function readUploadTask(
	page: Page,
	id: string,
): Promise<UploadTaskView> {
	const result = await rpc<{ task: UploadTaskView }>(page, "/uploads/get", {
		id,
	});
	return result.task;
}
