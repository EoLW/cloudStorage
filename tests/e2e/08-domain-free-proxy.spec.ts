import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "@playwright/test";

import {
	API_URL,
	apiPath,
	createFolder,
	createTextFile,
	DIRECT_API_URL,
	ensureLoggedIn,
	FOUNDER,
	openFolder,
	trackUnexpectedDirectApiRequests,
	uploadFileViaInput,
	WEB_URL,
} from "./helpers";
import { readRootEnvValue, resolveStorageRoot } from "./root-env";

const FIXTURES_DIR = join(process.cwd(), "test-results", "fixtures-proxy");
const LARGE_BIN_NAME = "proxy-12mb.bin";
const LARGE_BIN_PATH = join(FIXTURES_DIR, LARGE_BIN_NAME);
const LARGE_BIN_SIZE = 12 * 1024 * 1024;
const PNG_PATH = join(FIXTURES_DIR, "proxy-dot.png");
const NOTE_PATH = join(FIXTURES_DIR, "proxy-note.txt");

const PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test.beforeAll(() => {
	mkdirSync(FIXTURES_DIR, { recursive: true });
	const largeBuffer = Buffer.alloc(LARGE_BIN_SIZE, 0x5a);
	Buffer.from("CLOUD-E2E-").copy(largeBuffer, 0);
	Buffer.from("END-RANGE-BYTES!").copy(largeBuffer, LARGE_BIN_SIZE - 16);
	writeFileSync(LARGE_BIN_PATH, largeBuffer);
	writeFileSync(PNG_PATH, Buffer.from(PNG_BASE64, "base64"));
	writeFileSync(NOTE_PATH, "同源代理文本预览内容", "utf8");
});

test.describe
	.serial("去域名化配置、认证收敛与 /api 同源代理 (R1, R3, R5)", () => {
		test("R1: 单根 .env、健康检查与非破坏性 doctor 巡检正常", async ({
			request,
		}) => {
			const root = process.cwd();
			expect(existsSync(join(root, ".env"))).toBe(true);

			const health = await request.get(`${DIRECT_API_URL}/health`);
			expect(health.status()).toBe(200);
			const body = (await health.json()) as {
				status: "ok" | "degraded";
				database?: boolean;
				redis?: boolean;
				queue?: boolean;
				storage?: boolean;
			};
			expect(body.status).toBe("ok");
			expect(body.database).toBe(true);
			expect(body.redis).toBe(true);
			expect(body.queue).toBe(true);
			expect(body.storage).toBe(true);

			const doctorOutput = execFileSync(
				"bun",
				["run", "setup", "--", "doctor"],
				{
					cwd: root,
					encoding: "utf8",
					shell: process.platform === "win32",
				},
			);
			expect(doctorOutput.length).toBeGreaterThan(0);
		});

		test("R3: /api/auth/* 直连路由已移除并返回 404", async ({ request }) => {
			const endpoints: Array<{ method: "GET" | "POST"; path: string }> = [
				{ method: "GET", path: "/api/auth/get-session" },
				{ method: "POST", path: "/api/auth/sign-in/email" },
				{ method: "POST", path: "/api/auth/sign-out" },
				{ method: "GET", path: "/api/auth/session" },
			];

			for (const ep of endpoints) {
				const res = await request.fetch(`${DIRECT_API_URL}${ep.path}`, {
					method: ep.method,
					headers: { "Content-Type": "application/json" },
					data: ep.method === "POST" ? JSON.stringify({}) : undefined,
				});
				expect(res.status(), `${ep.method} ${ep.path} 应返回 404`).toBe(404);
			}

			const proxied = await request.get(apiPath("/auth/get-session"));
			expect(proxied.status()).toBe(404);
		});

		test("R3: CORS_ORIGIN 默认动态回显 Origin 并保持 credentials=true 且支持预检", async ({
			request,
		}) => {
			const origins = [
				"http://192.0.2.50:3001",
				"http://cloud.internal.test:8080",
			];

			for (const origin of origins) {
				const res = await request.post(`${DIRECT_API_URL}/rpc/auth/session`, {
					headers: {
						Origin: origin,
						"Content-Type": "application/json",
					},
					data: JSON.stringify({ json: {} }),
				});
				expect(res.status()).toBe(200);
				const headers = res.headers();
				expect(headers["access-control-allow-origin"]).toBe(origin);
				expect(headers["access-control-allow-origin"]).not.toBe("*");
				expect(headers["access-control-allow-credentials"]).toBe("true");

				const preflight = await request.fetch(
					`${DIRECT_API_URL}/rpc/auth/login`,
					{
						method: "OPTIONS",
						headers: {
							Origin: origin,
							"Access-Control-Request-Method": "POST",
							"Access-Control-Request-Headers": "Content-Type, X-Request-Id",
						},
					},
				);
				expect([200, 204]).toContain(preflight.status());
				const preHeaders = preflight.headers();
				expect(preHeaders["access-control-allow-origin"]).toBe(origin);
				expect(preHeaders["access-control-allow-origin"]).not.toBe("*");
				expect(preHeaders["access-control-allow-credentials"]).toBe("true");
			}
		});

		test("R3: COOKIE_SECURE=auto 按请求协议与 X-Forwarded-Proto 自适应附加 Secure", async ({
			page,
			request,
		}) => {
			// 确保创始人密码已确定为 FOUNDER.password
			await ensureLoggedIn(page);

			const httpLogin = await request.post(`${DIRECT_API_URL}/rpc/auth/login`, {
				headers: { "Content-Type": "application/json" },
				data: JSON.stringify({
					json: {
						identifier: FOUNDER.username,
						password: FOUNDER.password,
					},
				}),
			});
			expect(httpLogin.status()).toBe(200);
			const httpCookies = httpLogin
				.headersArray()
				.filter((h) => h.name.toLowerCase() === "set-cookie")
				.map((h) => h.value);
			expect(httpCookies.length).toBeGreaterThan(0);
			for (const cookie of httpCookies) {
				expect(cookie).not.toMatch(/^__Secure-/i);
				expect(cookie).not.toMatch(/;\s*Secure\b/i);
			}

			const httpsProxyLogin = await request.post(
				`${DIRECT_API_URL}/rpc/auth/login`,
				{
					headers: {
						"Content-Type": "application/json",
						"X-Forwarded-Proto": "https",
					},
					data: JSON.stringify({
						json: {
							identifier: FOUNDER.username,
							password: FOUNDER.password,
						},
					}),
				},
			);
			expect(httpsProxyLogin.status()).toBe(200);
			const httpsCookies = httpsProxyLogin
				.headersArray()
				.filter((h) => h.name.toLowerCase() === "set-cookie")
				.map((h) => h.value);
			expect(httpsCookies.length).toBeGreaterThan(0);
			for (const cookie of httpsCookies) {
				expect(cookie).not.toMatch(/^__Secure-/i);
				expect(cookie).toMatch(/;\s*Secure\b/i);
			}
		});

		test("R1, R4, R5: 浏览器全流程走同源 /api（零直连）、>10MB 上传、Range 206/416、相对分享链接与 WebDAV 地址", async ({
			page,
			browser,
			request,
		}) => {
			// 未认证访问受保护 RPC 代理返回 401
			const anonCtx = await browser.newContext();
			const unauthRpc = await anonCtx.request.post(apiPath("/rpc/files/list"), {
				headers: { "Content-Type": "application/json" },
				data: JSON.stringify({ json: {} }),
			});
			expect(unauthRpc.status()).toBe(401);
			await anonCtx.close();

			const tracker = trackUnexpectedDirectApiRequests(page);

			await ensureLoggedIn(page);
			// HTTP 会话刷新保持
			await page.reload();
			await expect(
				page.getByRole("heading", { name: "全部文件" }),
			).toBeVisible();

			const folder = `E2E 代理_${Date.now()}`;
			await createFolder(page, folder);
			await openFolder(page, folder);

			// 获取当前 folderId
			const folderId = new URL(page.url()).searchParams.get("folder");
			expect(folderId).toBeTruthy();

			// >10MB 上传 + 图片 + 文本通过 /api/data/uploads/*
			await uploadFileViaInput(page, [LARGE_BIN_PATH, PNG_PATH, NOTE_PATH]);
			const panel = page.getByRole("region", { name: "上传队列" });
			await expect(panel).toBeVisible({ timeout: 20_000 });
			await expect(panel.getByText("上传完成", { exact: true })).toBeVisible({
				timeout: 90_000,
			});
			await panel.locator('button[aria-label="清除已完成"]').click();
			await expect(panel).toBeHidden();

			const fileList = page.getByLabel("文件列表");
			await expect(
				fileList.getByText(LARGE_BIN_NAME, { exact: true }),
			).toBeVisible();
			await expect(
				fileList.getByText("proxy-dot.png", { exact: true }),
			).toBeVisible();

			// 解析 STORAGE_ROOT（优先环境变量，其次根目录 .env，否则 <repoRoot>/storage）并验证落盘非空
			const root = process.cwd();
			const configuredStorageRoot =
				process.env.STORAGE_ROOT?.trim() ||
				readRootEnvValue(root, "STORAGE_ROOT")?.trim() ||
				"";
			const resolvedStorageRoot = resolveStorageRoot(
				root,
				configuredStorageRoot,
			);
			expect(existsSync(resolvedStorageRoot)).toBe(true);
			expect(readdirSync(resolvedStorageRoot).length).toBeGreaterThan(0);

			// 预览图片并验证同源缩略图
			await fileList.getByText("proxy-dot.png", { exact: true }).dblclick();
			const image = page.getByRole("dialog").locator("img").first();
			await expect(image).toBeVisible({ timeout: 20_000 });
			const imageSrc = await image.getAttribute("src");
			const pngNodeId = imageSrc?.match(/\/data\/nodes\/([^/]+)\/content/)?.[1];
			expect(pngNodeId).toBeTruthy();
			await page.keyboard.press("Escape");

			let thumbOk = false;
			for (let attempt = 0; attempt < 15; attempt += 1) {
				const thumbRes = await page.request.get(
					apiPath(`/data/nodes/${pngNodeId}/thumbnail`),
				);
				if (thumbRes.ok() && (await thumbRes.body()).byteLength > 0) {
					expect(thumbRes.headers()["content-type"]).toContain("image/webp");
					thumbOk = true;
					break;
				}
				await page.waitForTimeout(1000);
			}
			expect(thumbOk).toBe(true);

			// 通过 /api/rpc/files/list 查询 12MB 文件节点 ID 并测试 Range 206 / 416 / 404
			const listRes = await page.request.post(apiPath("/rpc/files/list"), {
				headers: { "Content-Type": "application/json" },
				data: JSON.stringify({ json: { parentId: folderId } }),
			});
			expect(listRes.status()).toBe(200);
			const listJson = (await listRes.json()) as {
				json: { items: Array<{ id: string; name: string }> };
			};
			const bigNode = listJson.json.items.find(
				(item) => item.name === LARGE_BIN_NAME,
			);
			expect(bigNode).toBeTruthy();
			if (!bigNode) {
				throw new Error("未在文件列表中找到 12MB 上传文件");
			}

			const rangeHead = await page.request.get(
				apiPath(`/data/nodes/${bigNode.id}/content`),
				{ headers: { Range: "bytes=0-9" } },
			);
			expect(rangeHead.status()).toBe(206);
			expect(rangeHead.headers()["content-range"]).toBe(
				`bytes 0-9/${LARGE_BIN_SIZE}`,
			);
			expect((await rangeHead.body()).toString("utf8")).toBe("CLOUD-E2E-");

			const rangeTail = await page.request.get(
				apiPath(`/data/nodes/${bigNode.id}/content`),
				{ headers: { Range: "bytes=-16" } },
			);
			expect(rangeTail.status()).toBe(206);
			expect((await rangeTail.body()).toString("utf8")).toBe(
				"END-RANGE-BYTES!",
			);

			const rangeInvalid = await page.request.get(
				apiPath(`/data/nodes/${bigNode.id}/content`),
				{ headers: { Range: `bytes=${LARGE_BIN_SIZE + 100}-` } },
			);
			expect(rangeInvalid.status()).toBe(416);

			const missingNode = await page.request.get(
				apiPath("/data/nodes/nonexistent_e2e_node/content"),
			);
			expect(missingNode.status()).toBe(404);

			// 分享链接返回相对路径 /s/${token}，UI 展示 ${WEB_URL}/s/${token}
			await createTextFile(page, "proxy-share.txt", "相对路径分享测试");
			await page
				.getByRole("button", { name: "proxy-share.txt 的操作" })
				.first()
				.click();
			await page.getByRole("menuitem", { name: "分享" }).click();
			await page.getByLabel("访问密码").fill("ProxyShare123!");
			const [shareCreateRes] = await Promise.all([
				page.waitForResponse(
					(r) =>
						r.url().includes("/rpc/shares/create") &&
						r.request().method() === "POST",
				),
				page.getByRole("button", { name: "创建分享链接" }).click(),
			]);
			const sharePayload = (await shareCreateRes.json()) as {
				json: {
					share: { id: string; nodeId: string };
					token: string;
					url: string;
				};
			};
			expect(sharePayload.json.url).toBe(`/s/${sharePayload.json.token}`);

			await expect(page.getByText("链接已就绪")).toBeVisible();
			const uiShareUrl = await page.getByLabel("分享链接").inputValue();
			expect(uiShareUrl).toBe(`${WEB_URL}/s/${sharePayload.json.token}`);
			await page.getByRole("button", { name: "完成" }).click();

			// 访客浏览器打开分享页，全程无直连后端请求
			const guestCtx = await browser.newContext();
			const guestPage = await guestCtx.newPage();
			const guestTracker = trackUnexpectedDirectApiRequests(guestPage);
			await guestPage.goto(uiShareUrl);
			await guestPage.getByLabel("访问密码").fill("ProxyShare123!");
			await guestPage
				.getByRole("button", { name: "解锁", exact: true })
				.click();
			await expect(guestPage.getByText("共享文件")).toBeVisible({
				timeout: 15_000,
			});
			const guestDl = await guestCtx.request.get(
				apiPath(
					`/data/shares/${encodeURIComponent(sharePayload.json.token)}/nodes/${encodeURIComponent(sharePayload.json.share.nodeId)}/download`,
				),
			);
			expect(guestDl.status()).toBe(200);
			expect(await guestDl.text()).toBe("相对路径分享测试");
			guestTracker.assertNoDirectApiRequests();
			guestTracker.stop();
			await guestCtx.close();

			// 设置页与 WebDAV 地址展示
			await page.goto("/settings/profile");
			await expect(
				page.getByRole("heading", { name: "个人资料" }),
			).toBeVisible();

			await page.goto("/settings/webdav");
			await expect(
				page.getByRole("heading", { name: "WebDAV 凭据" }),
			).toBeVisible();
			if (!process.env.E2E_API_URL) {
				await expect(page.getByText(`${WEB_URL}/webdav`)).toBeVisible();
			}

			// /webdav 与 /api/webdav 匿名请求均返回 401
			const davDirectUnauth = await request.fetch(`${WEB_URL}/webdav/`, {
				method: "PROPFIND",
				headers: { Depth: "0" },
			});
			expect(davDirectUnauth.status()).toBe(401);

			const davUnauth = await request.fetch(`${API_URL}/webdav/`, {
				method: "PROPFIND",
				headers: { Depth: "0" },
			});
			expect(davUnauth.status()).toBe(401);

			tracker.assertNoDirectApiRequests();
			expect(
				tracker.sameOriginApiRequests.some((r) => r.includes("/api/rpc/")),
			).toBe(true);
			expect(
				tracker.sameOriginApiRequests.some((r) => r.includes("/api/data/")),
			).toBe(true);
			tracker.stop();
		});
	});
