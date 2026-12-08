import { expect, test } from "@playwright/test";

import { API_URL, ensureLoggedIn } from "./helpers";

test.describe
	.serial("存储、账户与治理", () => {
		test.beforeEach(async ({ page }) => {
			await ensureLoggedIn(page);
		});

		test("存储页展示默认连接、健康检查并可保存配额", async ({ page }) => {
			await page.goto("/storage");
			await expect(
				page.getByRole("heading", { name: "存储", exact: true, level: 1 }),
			).toBeVisible();
			await expect(
				page.getByRole("heading", { name: "存储连接", exact: true }),
			).toBeVisible();
			await expect(page.getByText("本地存储").first()).toBeVisible();
			await expect(page.getByText("默认连接").first()).toBeVisible();
			await expect(page.getByLabel("存储使用量")).toBeVisible();
			await expect(page.getByText("健康检查")).toBeVisible();

			await page.getByLabel("系统配额（GB，留空不限制）").fill("5");
			await page.getByRole("button", { name: "保存配额设置" }).click();
			await expect(page.getByText("配额与并发设置已保存")).toBeVisible();
			await page.getByLabel("系统配额（GB，留空不限制）").fill("");
			await page.getByRole("button", { name: "保存配额设置" }).click();
		});

		test("新增云连接、测试失败并可删除非默认连接", async ({ page }) => {
			const connectionName = `E2E S3 ${Date.now()}`;
			await page.goto("/storage");
			await page.getByRole("button", { name: "新增连接" }).click();
			const dialog = page.getByRole("dialog");
			await expect(
				dialog.getByRole("heading", { name: "新建存储连接" }),
			).toBeVisible();
			await dialog.getByLabel("连接名称").fill(connectionName);
			await dialog.getByLabel("Bucket").fill("e2e-bucket");
			await dialog.getByLabel("Endpoint").fill("http://127.0.0.1:9");
			await dialog.getByLabel("Access Key ID").fill("e2e-access-key");
			await dialog.getByLabel("Secret Access Key").fill("e2e-secret-key");
			await dialog.getByRole("button", { name: "测试连接" }).click();
			await expect(dialog.getByText("连接测试存在问题")).toBeVisible({
				timeout: 60_000,
			});

			await dialog.getByRole("button", { name: "创建连接" }).click();
			await expect(page.getByText("存储连接已创建")).toBeVisible();
			const card = page.locator("article").filter({ hasText: connectionName });
			await expect(card).toBeVisible();
			await card.getByLabel("删除连接").click();
			await page
				.getByRole("dialog")
				.getByRole("button", { name: "删除连接", exact: true })
				.click();
			await expect(page.getByText("连接已删除")).toBeVisible();
			await expect(card).toHaveCount(0);
		});

		test("个人资料可修改显示名称", async ({ page }) => {
			await page.goto("/settings/profile");
			await expect(
				page.getByRole("heading", { name: "个人资料" }),
			).toBeVisible();
			const profileForm = page.locator("form").first();
			await profileForm.getByLabel("显示名称").fill("云盘维护者");
			await profileForm.getByRole("button", { name: "保存资料" }).click();
			await expect(
				page.getByRole("main").getByText("资料已保存"),
			).toBeVisible();
			await expect(page.getByText("云盘维护者").first()).toBeVisible();

			await profileForm.getByLabel("显示名称").fill("创始人");
			await profileForm.getByRole("button", { name: "保存资料" }).click();
			await expect(
				page.getByRole("main").getByText("资料已保存"),
			).toBeVisible();
		});

		test("SMTP 页面可见且未配置时测试给出提示", async ({ page }) => {
			await page.goto("/admin/smtp");
			await expect(
				page.getByRole("heading", { name: "SMTP 设置" }),
			).toBeVisible();
			await expect(page.getByText(/未配置|已配置/).first()).toBeVisible();
			await page.getByRole("button", { name: "发送测试邮件" }).click();
			await expect(page.getByText("测试失败")).toBeVisible({
				timeout: 30_000,
			});
		});

		test("审计日志可筛选并导出 CSV", async ({ page }) => {
			await page.goto("/admin/audit");
			await expect(
				page.getByRole("heading", { name: "审计日志" }),
			).toBeVisible();
			await expect(page.getByRole("row").nth(1)).toBeVisible({
				timeout: 20_000,
			});
			await page.getByLabel("动作").selectOption("auth.login");
			await expect(page.getByRole("row").nth(1)).toBeVisible();

			const downloadPromise = page.waitForEvent("download");
			await page.getByRole("button", { name: "导出 CSV" }).click();
			const download = await downloadPromise;
			expect(download.suggestedFilename()).toMatch(/audit-.*\.csv/);
			await expect(page.getByText("已导出 CSV")).toBeVisible();
		});

		test("创始人可邀请管理员，普通管理员被拒绝治理接口", async ({
			page,
			browser,
		}) => {
			await page.goto("/admin/users");
			await expect(
				page.getByRole("heading", { name: "成员管理" }),
			).toBeVisible();

			await page.getByRole("button", { name: "邀请管理员" }).click();
			await page.getByLabel("邀请邮箱").fill("e2e-admin@example.com");
			const [inviteResponse] = await Promise.all([
				page.waitForResponse(
					(response) =>
						response.url().includes("/rpc/admin/invite") &&
						response.request().method() === "POST",
				),
				page.getByRole("button", { name: "发送邀请" }).click(),
			]);
			const invitePayload = (await inviteResponse.json()) as {
				json: {
					inviteId?: string;
					temporaryPassword?: string;
					mode?: string;
				};
			};
			await expect(page.getByText("邀请已创建")).toBeVisible();
			await expect(page.getByText("临时密码", { exact: true })).toBeVisible();
			const tempPassword = invitePayload.json.temporaryPassword;
			expect(tempPassword).toBeTruthy();
			if (!tempPassword) {
				throw new Error("未配置 SMTP 时应返回临时密码");
			}
			await page.getByRole("button", { name: "完成" }).click();
			await expect(
				page.getByRole("row", { name: /e2e-admin@example\.com/ }),
			).toBeVisible();

			const adminContext = await browser.newContext();
			const adminPage = await adminContext.newPage();
			await adminPage.goto("/login");
			await adminPage.getByLabel("用户名或邮箱").fill("e2e-admin@example.com");
			await adminPage.getByLabel("密码", { exact: true }).fill(tempPassword);
			await adminPage
				.getByRole("button", { name: "登录", exact: true })
				.click();
			await adminPage.waitForURL("**/change-password");
			await adminPage.getByLabel("当前密码").fill(tempPassword);
			await adminPage
				.getByLabel("新密码", { exact: true })
				.fill("E2eAdmin12345");
			await adminPage.getByLabel("确认新密码").fill("E2eAdmin12345");
			await adminPage.getByRole("button", { name: "保存新密码" }).click();
			await adminPage.waitForURL("**/files");

			const nav = adminPage.getByRole("navigation", { name: "主导航" });
			await expect(nav.getByRole("link", { name: "全部文件" })).toBeVisible();
			await expect(nav.getByRole("link", { name: "成员管理" })).toHaveCount(0);
			await expect(nav.getByRole("link", { name: "审计日志" })).toHaveCount(0);

			const adminListUrl = `${API_URL}/rpc/admin/list`;
			const forbiddenStatus = await adminPage.evaluate(async (url) => {
				const response = await fetch(url, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ json: {} }),
				});
				return response.status;
			}, adminListUrl);
			expect(forbiddenStatus).toBe(403);

			// 创始人删除该管理员，会话立即失效
			const row = page.getByRole("row", { name: /e2e-admin@example\.com/ });
			await row.getByLabel("删除管理员").click();
			await page
				.getByRole("dialog")
				.getByRole("button", { name: "删除管理员", exact: true })
				.click();
			await expect(page.getByText("管理员已删除")).toBeVisible();

			await adminPage.reload();
			await adminPage.waitForURL(/\/login/, { timeout: 20_000 });
			await adminContext.close();
		});

		test("移动端可浏览文件，高风险设置只读", async ({ page }) => {
			await page.setViewportSize({ width: 390, height: 844 });
			await page.goto("/files");
			await expect(
				page.getByRole("heading", { name: "全部文件" }),
			).toBeVisible();
			await expect(
				page.getByRole("navigation", { name: "主导航" }).first(),
			).toBeHidden();

			await page.goto("/admin/users");
			await expect(
				page.getByText("成员管理属于高风险设置，请在桌面端完成操作。"),
			).toBeVisible();
			await expect(
				page.getByRole("button", { name: "邀请管理员" }),
			).toBeHidden();

			await page.goto("/storage");
			await expect(
				page.getByText("存储连接与同步属于高风险设置，请在桌面端完成修改。"),
			).toBeVisible();
			await expect(page.getByRole("button", { name: "新增连接" })).toBeHidden();
		});
	});
