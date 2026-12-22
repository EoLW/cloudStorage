import { readFile } from "node:fs/promises";
import {
	type APIRequestContext,
	type BrowserContext,
	expect,
	type Page,
	request,
	test,
} from "@playwright/test";
import { redactDiagnostic } from "../../scripts/lib/tool-options";
import { acceptanceEnv, requireCredentials } from "./env";

const config = acceptanceEnv();
const requestedRunId = process.env.ACCEPTANCE_RUN_ID;
const runId =
	requestedRunId && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(requestedRunId)
		? requestedRunId
		: crypto.randomUUID();
const sandbox = `__acceptance_${runId}`;
const textName = `${runId}.txt`;
const renamed = `验收-${textName}`;
const imageName = `${runId}.png`;
const content = `浏览器验收 ${runId}`;
const davName = `acceptance-${runId}`;
const mcpName = `acceptance-mcp-${runId}`;
const errors: string[] = [];
let cookies: Awaited<ReturnType<BrowserContext["cookies"]>> = [];
let rootId = "";
let shareId = "";
let createdRoot = false;
let apiRequests = 0;

function redactSharePaths(text: string) {
	return text.replace(/(\/(?:s|data\/shares)\/)[^/\s?#]+/g, "$1[隐藏]");
}

/** 仅保留 HTTP 来源和路径，分享令牌与查询参数不能进入断言详情。 */
function requestLocation(url: URL) {
	if (!["http:", "https:"].includes(url.protocol)) return url.protocol;
	return url.origin + redactSharePaths(url.pathname);
}

function observe(page: Page) {
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (!["http:", "https:"].includes(url.protocol)) return;
		if (url.origin === config.web) {
			if (url.pathname.startsWith("/api/")) apiRequests++;
			return;
		}
		if (
			url.port === "3000" ||
			/^\/(?:api|rpc|data|webdav|mcp)(?:\/|$)/.test(url.pathname)
		)
			errors.push(
				`请求绕过同源代理 ${request.method()} ${requestLocation(url)}`,
			);
	});
	page.on("pageerror", (error) => {
		const name = /^[A-Za-z]+Error$/.test(error.name) ? error.name : "Error";
		errors.push(`页面异常 ${name} ${requestLocation(new URL(page.url()))}`);
	});
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		const source = URL.parse(message.location().url);
		const text = message.text();
		// 文件图标允许缩略图未就绪时回退，本次上传仍由 expectThumbnail 验证。
		if (
			source?.origin === config.web &&
			/^\/api\/data\/nodes\/[^/]+\/thumbnail$/.test(source.pathname) &&
			/^Failed to load resource: the server responded with a status of 404\b/.test(
				text,
			)
		)
			return;
		const url = source ?? new URL(page.url());
		const path = ["http:", "https:"].includes(url.protocol)
			? redactSharePaths(url.pathname)
			: url.protocol;
		const summary = redactDiagnostic(text, [
			config.password,
			...cookies.map((cookie) => cookie.value),
		]);
		errors.push(
			`控制台错误 ${path}: ${redactSharePaths(summary).replace(/\s+/g, " ").slice(0, 240)}`,
		);
	});
	page.on("response", (response) => {
		if (response.status() >= 500)
			errors.push(
				`HTTP ${response.status()} ${response.request().method()} ${requestLocation(new URL(response.url()))}`,
			);
	});
}

/** 原图可读后再验证 Worker 已为本次上传生成非空 WebP，不跟随跨域重定向。 */
async function expectThumbnail(client: APIRequestContext, src: string | null) {
	const nodeId = src?.match(/\/data\/nodes\/([a-zA-Z0-9_-]+)\/content/)?.[1];
	if (!nodeId) throw new Error("预览地址缺少图片节点 ID");
	const url = `${config.web}/api/data/nodes/${nodeId}/thumbnail`;
	await expect
		.poll(
			async () => {
				const response = await client.get(url, {
					maxRedirects: 0,
					timeout: 5000,
				});
				return {
					status: response.status(),
					webp:
						response.headers()["content-type"]?.includes("image/webp") ?? false,
					nonempty: (await response.body()).byteLength > 0,
				};
			},
			{
				timeout: 15_000,
				intervals: [1000],
				message: "等待 Worker 生成图片缩略图",
			},
		)
		.toEqual({ status: 200, webp: true, nonempty: true });
}

async function rpc<T>(
	client: APIRequestContext,
	path: string,
	input: unknown = {},
): Promise<T> {
	const response = await client.post(`${config.web}/api/rpc/${path}`, {
		data: { json: input },
		timeout: 10_000,
		maxRedirects: 0,
	});
	if (!response.ok())
		throw new Error(`${path} 失败，HTTP ${response.status()}`);
	return (await response.json()).json;
}

type Item = {
	id: string;
	name: string;
	revokedAt?: string | null;
	nodeId?: string;
	parentId?: string;
};
async function findRoot(client: APIRequestContext) {
	let cursor: string | undefined;
	do {
		const result: { items: Item[]; nextCursor?: string } = await rpc(
			client,
			"files/list",
			{ parentId: null, cursor, limit: 500 },
		);
		const match = result.items.find((item) => item.name === sandbox);
		if (match) return match.id;
		cursor = result.nextCursor;
	} while (cursor);
	return "";
}

async function action(page: Page, name: string, label: string) {
	await page
		.getByLabel("文件列表")
		.getByText(name, { exact: true })
		.click({ button: "right" });
	await page
		.getByRole("menu", { name: "文件操作" })
		.getByRole("menuitem", { name: label, exact: true })
		.click();
}
async function download(page: Page, trigger: () => Promise<void>) {
	const [file] = await Promise.all([page.waitForEvent("download"), trigger()]);
	expect(await readFile(await file.path())).toEqual(Buffer.from(content));
}
async function createFolder(page: Page, name: string) {
	await page
		.getByLabel("文件列表")
		.click({ button: "right", position: { x: 5, y: 5 } });
	await page.getByRole("menuitem", { name: "新建文件夹" }).click();
	await page.getByLabel("文件夹名称").fill(name);
	const [response] = await Promise.all([
		page.waitForResponse((r) => r.url().endsWith("/rpc/files/createFolder")),
		page.getByRole("button", { name: "确定" }).click(),
	]);
	expect(response.ok()).toBeTruthy();
	return (await response.json()).json.node as Item;
}

test.describe.configure({ mode: "serial" });
test.beforeEach(async ({ page }) => {
	errors.length = 0;
	apiRequests = 0;
	observe(page);
	if (cookies.length) await page.context().addCookies(cookies);
});
test.afterEach(() => {
	expect(errors).toEqual([]);
});

// 登录请求和一次性凭据不能进入跟踪包、截图或附件。
test.describe("登录", () => {
	test.beforeEach(async ({ page }) => {
		await page.context().tracing.stopChunk();
	});
	test.afterEach(async ({ page }) => {
		await page.goto("about:blank");
		await page.context().tracing.startChunk();
	});
	test("同源健康、登录与刷新后的会话", async ({ page }) => {
		requireCredentials(config);
		const health = await page.request.get("/api/health", { maxRedirects: 0 });
		expect(health.status()).toBe(200);
		expect(await health.json()).toMatchObject({
			status: "ok",
			database: true,
			redis: true,
			storage: true,
			queue: true,
		});
		await page.goto("/login");
		await page.waitForFunction(
			() => document.documentElement.dataset.hydrated === "true",
		);
		await page.getByLabel("用户名或邮箱").fill(config.username);
		const password = page.getByLabel("密码", { exact: true });
		try {
			await password.evaluate((input: HTMLInputElement, value) => {
				Object.getOwnPropertyDescriptor(
					HTMLInputElement.prototype,
					"value",
				)?.set?.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			}, config.password);
		} catch {
			throw new Error("无法填写密码");
		}
		const [login] = await Promise.all([
			page.waitForResponse(
				(r) => r.url() === `${config.web}/api/rpc/auth/login`,
			),
			page.getByRole("button", { name: "登录", exact: true }).click(),
		]);
		if (!login.ok()) {
			await password.clear();
			throw new Error(
				login.status() === 401
					? "验收账号或密码与目标实例不匹配，未改密"
					: `登录失败，HTTP ${login.status()}`,
			);
		}
		cookies = await page.context().cookies();
		if ((await login.json()).json.mustChangePassword)
			throw new Error("账号仍需首次改密，验收已停止，未改密");
		await page.waitForURL(/\/files(?:\?|$)/);
		await page.reload();
		await expect(page.getByRole("heading", { name: "全部文件" })).toBeVisible();
		expect(new URL(page.url()).pathname).toBe("/files");
		expect(apiRequests).toBeGreaterThan(0);
	});
});

test("沙箱目录、上传、预览、收藏、搜索、下载及回收站恢复", async ({ page }) => {
	await page.goto("/files");
	expect(await findRoot(page.request)).toBe("");
	createdRoot = true;
	const root = await createFolder(page, sandbox);
	rootId = root.id;
	expect(root.name).toBe(sandbox);
	await page
		.getByLabel("文件列表")
		.getByText(sandbox, { exact: true })
		.dblclick();
	await expect(page.getByRole("heading", { name: sandbox })).toBeVisible();
	expect(new URL(page.url()).searchParams.get("folder")).toBe(rootId);
	expect((await createFolder(page, "子目录")).parentId).toBe(rootId);
	await page.getByLabel("上传文件或文件夹").click();
	await page
		.getByRole("dialog")
		.locator('input[type="file"]')
		.first()
		.setInputFiles([
			{ name: textName, mimeType: "text/plain", buffer: Buffer.from(content) },
			{
				name: imageName,
				mimeType: "image/png",
				buffer: Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
					"base64",
				),
			},
		]);
	const list = page.getByLabel("文件列表");
	await expect(list.getByText(textName, { exact: true })).toBeVisible({
		timeout: 45_000,
	});
	await expect(list.getByText(imageName, { exact: true })).toBeVisible();
	await list.getByText(textName, { exact: true }).dblclick();
	await expect(page.getByText(content, { exact: true })).toBeVisible();
	await page.keyboard.press("Escape");
	await list.getByText(imageName, { exact: true }).dblclick();
	const image = page.getByRole("dialog").locator("img").first();
	await expect
		.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth))
		.toBeGreaterThan(0);
	const imageSrc = await image.getAttribute("src");
	await page.keyboard.press("Escape");
	await expectThumbnail(page.request, imageSrc);
	await action(page, textName, "重命名");
	await page.getByLabel("新名称").fill(renamed);
	await page.getByRole("button", { name: "确定" }).click();
	await action(page, renamed, "收藏");
	await expect(page.getByText("已加入收藏", { exact: true })).toBeVisible();
	await page.goto("/favorites");
	await expect(list.getByText(renamed, { exact: true })).toBeVisible();
	const search = page.getByLabel("搜索文件").first();
	await search.fill(renamed);
	await search.press("Enter");
	await page.waitForURL(/\/search\?/);
	await expect(list.getByText(renamed, { exact: true })).toBeVisible();
	await page.goto(`/files?folder=${rootId}`);
	await action(page, renamed, "取消收藏");
	await expect(page.getByText("已取消收藏", { exact: true })).toBeVisible();
	await page.goto(`/files?folder=${rootId}`);
	await download(page, () => action(page, renamed, "下载"));
	await action(page, renamed, "删除");
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "移入回收站", exact: true })
		.click();
	await expect(list.getByText(renamed, { exact: true })).toHaveCount(0);
	await page.goto("/trash");
	const row = page
		.getByRole("row")
		.filter({ has: page.getByText(renamed, { exact: true }) });
	await row.getByLabel("恢复", { exact: true }).click();
	await expect(row).toHaveCount(0);
	await page.goto(`/files?folder=${rootId}`);
	await expect(list.getByText(renamed, { exact: true })).toBeVisible();
});

test("公开分享、无痕浏览和下载、撤销失效", async ({ page, browser }) => {
	await page.goto(`/files?folder=${rootId}`);
	await action(page, renamed, "分享");
	const [result] = await Promise.all([
		page.waitForResponse((r) => r.url().endsWith("/rpc/shares/create")),
		page.getByRole("button", { name: "创建分享链接" }).click(),
	]);
	shareId = (await result.json()).json.share.id;
	const url = new URL(
		await page.getByLabel("分享链接").inputValue(),
		config.web,
	);
	expect(url.origin).toBe(config.web);
	const guest = await browser.newContext();
	try {
		const visitor = await guest.newPage();
		observe(visitor);
		await visitor.goto(url.href);
		await expect(visitor.getByRole("heading", { name: renamed })).toBeVisible();
		await visitor.getByRole("button", { name: "预览" }).click();
		await expect(visitor.getByText(content, { exact: true })).toBeVisible();
		await visitor.keyboard.press("Escape");
		await download(visitor, () =>
			visitor.getByRole("button", { name: "下载" }).click(),
		);
		await rpc(page.request, "shares/revoke", { id: shareId });
		const denied = await guest.request.post(
			`${config.web}/api/rpc/publicShares/info`,
			{ data: { json: { token: url.pathname.split("/").at(-1) } } },
		);
		expect([403, 404, 410]).toContain(denied.status());
	} finally {
		await guest.close();
	}
});

test.describe("临时授权", () => {
	test.beforeEach(async ({ page }) => {
		await page.context().tracing.stopChunk();
	});
	test.afterEach(async ({ page }) => {
		await page.goto("about:blank");
		await page.context().tracing.startChunk();
	});
	for (const kind of ["webdav", "mcp"] as const) {
		test(`${kind} 凭据验证与立即撤销`, async ({ page }) => {
			const name = kind === "webdav" ? davName : mcpName;
			await page.goto(`/settings/${kind}`);
			await page.getByRole("button", { name: "新建凭据" }).click();
			await page.getByLabel("凭据名称").fill(name);
			if (kind === "mcp") {
				await expect(page.getByRole("radio", { name: "只读" })).toBeChecked();
				await page.getByRole("button", { name: "选择文件夹" }).click();
				await page.getByRole("button", { name: sandbox, exact: true }).click();
				await page.getByRole("button", { name: "选择此文件夹" }).click();
			}
			const [response] = await Promise.all([
				page.waitForResponse((r) =>
					r.url().endsWith(`/rpc/${kind}/createCredential`),
				),
				page.getByRole("button", { name: "生成凭据" }).click(),
			]);
			const { credential, password } = (await response.json()).json;
			try {
				await page.getByRole("button", { name: "我已保存" }).click();
				await expect(page.getByText(name, { exact: true })).toBeVisible();
				if (kind === "mcp") {
					expect(credential.permission).toBe("read");
					expect(credential.rootNodeId).toBe(rootId);
				} else {
					const basic = Buffer.from(
						`${credential.username}:${password}`,
					).toString("base64");
					const dav = await fetch(`${config.web}/webdav/`, {
						method: "PROPFIND",
						headers: { Authorization: `Basic ${basic}`, Depth: "0" },
						signal: AbortSignal.timeout(15_000),
					});
					expect(dav.status).toBe(207);
				}
			} finally {
				await rpc(page.request, `${kind}/revokeCredential`, {
					id: credential.id,
				});
			}
		});
	}
});

test("分享、存储、AI、审计、成员与个人资料", async ({ page }) => {
	for (const [path, heading] of Object.entries({
		"/shares": "分享管理",
		"/storage": "存储",
		"/admin/ai": "AI 模型",
		"/admin/audit": "审计日志",
		"/admin/users": "成员管理",
		"/settings/profile": "个人资料",
	})) {
		const response = await page.goto(path);
		expect(response?.ok()).toBeTruthy();
		await expect(
			page.getByRole("heading", { name: heading, exact: true }),
		).toBeVisible();
		expect(new URL(page.url()).pathname).toBe(path);
	}
});

test.afterAll(async () => {
	if (!cookies.length) return;
	const client = await request.newContext({
		storageState: { cookies, origins: [] },
	});
	const failures: string[] = [];
	async function clean(label: string, operation: () => Promise<unknown>) {
		try {
			await operation();
		} catch {
			failures.push(label);
		}
	}
	try {
		for (const [kind, name] of [
			["webdav", davName],
			["mcp", mcpName],
		] as const) {
			await clean(kind, async () => {
				const path = `${kind}/listCredentials`;
				const active = async () =>
					(await rpc<{ items: Item[] }>(client, path)).items.filter(
						(item) => item.name === name && !item.revokedAt,
					);
				for (const item of await active())
					await rpc(client, `${kind}/revokeCredential`, { id: item.id });
				expect((await active()).length).toBe(0);
			});
		}
		if (shareId)
			await clean("分享", async () => {
				await rpc(client, "shares/revoke", { id: shareId });
				await rpc(client, "shares/purge", { id: shareId });
			});
		if (createdRoot)
			await clean(sandbox, async () => {
				const current = await findRoot(client);
				if (!rootId) rootId = current;
				if (!rootId) return;
				expect(current).toBe(rootId);
				const ids = [rootId];
				await rpc(client, "files/delete", { ids });
				expect(
					(
						await rpc<{ deleted: number }>(client, "trash/deleteForever", {
							ids,
						})
					).deleted,
				).toBe(1);
				expect(await findRoot(client)).toBe("");
				const trash = await rpc<{ items: Item[] }>(client, "trash/list", {});
				expect(
					trash.items.some(
						(item) => item.id === rootId || item.name === sandbox,
					),
				).toBe(false);
			});
	} finally {
		await clean("注销本次会话", () => rpc(client, "auth/logout"));
		await client.dispose();
	}
	expect(failures, "未完成清理的本次资源").toEqual([]);
});
