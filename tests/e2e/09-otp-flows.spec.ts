import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures";

import { apiPath, ensureLoggedIn, FOUNDER, loginAs } from "./helpers";
import { SmtpSink } from "./smtp-sink";

const RUN_TAG = Date.now();
const SMTP_FROM_EMAIL = "noreply@e2e.local";

async function fillEmailField(page: Page, email: string) {
	const input = page
		.locator('input[name="email"]')
		.or(page.getByLabel(/邮箱/))
		.first();
	await expect(input).toBeVisible({ timeout: 15_000 });
	await input.fill(email);
}

async function fillOtpField(page: Page, code: string) {
	const input = page
		.locator('input[name="code"], input[name="otp"]')
		.or(page.getByLabel(/验证码/))
		.or(page.getByPlaceholder(/6\s*位|验证码/))
		.first();
	await expect(input).toBeVisible({ timeout: 15_000 });
	await input.fill(code);
}

function wrongCodeFor(realOtp: string): string {
	return realOtp === "000000" ? "111111" : "000000";
}

async function inviteViaUi(page: Page, email: string, name?: string) {
	await page.goto("/admin/users");
	await expect(page.getByRole("heading", { name: "成员管理" })).toBeVisible();
	await page.getByRole("button", { name: "邀请管理员" }).click();
	await page.getByLabel("邀请邮箱").fill(email);
	if (name) {
		await page.getByLabel(/显示名称/).fill(name);
	}
	const [inviteRes] = await Promise.all([
		page.waitForResponse(
			(r) =>
				r.url().includes("/rpc/admin/invite") &&
				r.request().method() === "POST",
		),
		page.getByRole("button", { name: "发送邀请" }).click(),
	]);
	expect(inviteRes.status()).toBe(200);
	const payload = (await inviteRes.json()) as {
		json: { inviteId: string; mode?: string; temporaryPassword?: string };
	};
	expect(payload.json.mode).toBe("email");
	expect(payload.json.temporaryPassword).toBeUndefined();

	const resultDialog = page.getByRole("dialog", { name: "邀请已发送" });
	await expect(resultDialog).toBeVisible();
	await expect(resultDialog.getByText("临时密码", { exact: true })).toHaveCount(
		0,
	);
	const dialogText = (await resultDialog.textContent()) ?? "";
	expect(dialogText).not.toMatch(/\/invite\/[A-Za-z0-9_-]{8,}/);
	await resultDialog.getByRole("button", { name: "完成" }).click();
	await expect(resultDialog).toBeHidden();
	return payload.json;
}

async function fillInviteForm(
	page: Page,
	opts: {
		email: string;
		code: string;
		username: string;
		password: string;
		name?: string;
	},
) {
	await fillEmailField(page, opts.email);
	await fillOtpField(page, opts.code);
	if (opts.name) {
		const nameInput = page
			.locator('input[name="name"]')
			.or(page.getByLabel(/显示名称/))
			.first();
		if (await nameInput.isVisible().catch(() => false)) {
			await nameInput.fill(opts.name);
		}
	}
	const usernameInput = page
		.locator('input[name="username"]')
		.or(page.getByLabel(/用户名/))
		.first();
	await usernameInput.fill(opts.username);

	const passwordInput = page
		.locator('input[name="password"]')
		.or(page.getByLabel(/^密码$/))
		.first();
	await passwordInput.fill(opts.password);

	const confirmInput = page
		.locator('input[name="confirmPassword"]')
		.or(page.getByLabel(/确认密码/))
		.first();
	if (await confirmInput.isVisible().catch(() => false)) {
		await confirmInput.fill(opts.password);
	}
}

async function submitInviteActivation(page: Page) {
	const submitButton = page
		.getByRole("button", { name: /创建管理员账户|激活|接受邀请|提交/ })
		.first();
	await expect(submitButton).toBeEnabled();
	await submitButton.click();
}

async function openResetPasswordPage(page: Page, email: string) {
	if (!page.url().includes("/reset-password")) {
		const link = page
			.getByRole("link", { name: /前往重置|重置密码|输入验证码/ })
			.first();
		if (await link.isVisible().catch(() => false)) {
			await link.click();
			await page.waitForURL(/\/reset-password/);
		} else {
			await page.goto("/reset-password");
		}
	}
	await fillEmailField(page, email);
}

async function submitResetPasswordForm(
	page: Page,
	opts: { email: string; code: string; newPassword: string },
) {
	await fillEmailField(page, opts.email);
	await fillOtpField(page, opts.code);
	const newPassInput = page
		.locator('input[name="newPassword"], input[name="password"]')
		.or(page.getByLabel(/^新密码$/))
		.first();
	await newPassInput.fill(opts.newPassword);

	const confirmInput = page
		.locator('input[name="confirmPassword"], input[name="confirmNewPassword"]')
		.or(page.getByLabel(/确认新密码|确认密码/))
		.first();
	if (await confirmInput.isVisible().catch(() => false)) {
		await confirmInput.fill(opts.newPassword);
	}

	await page
		.getByRole("button", { name: /重置密码|确认重置|保存新密码/ })
		.first()
		.click();
}

test.describe
	.serial("全量 6 位数字 OTP 认证闭环 (R4)", () => {
		let sink: SmtpSink;

		const primaryAdminEmail = `otp-admin-${RUN_TAG}@e2e.local`;
		const primaryAdminNewEmail = `otp-admin-new-${RUN_TAG}@e2e.local`;
		const primaryUsername = `otpadmin_${RUN_TAG}`;
		const primaryInitPass = "InviteInit123!";
		const primaryActivePass = "OtpActivePass123!";
		const primaryResetPass = "OtpResetPass456!";

		const secondaryEmail = `otp-sec-${RUN_TAG}@e2e.local`;
		const secondaryUsername = `otpsec_${RUN_TAG}`;
		const secondaryPass = "SecAdminPass123!";

		test.beforeAll(async () => {
			sink = await SmtpSink.start();
		});

		test.afterAll(async () => {
			await sink?.close();
		});

		test.beforeEach(() => {
			sink.clear();
		});

		test("配置本地环回 SMTP 接收器并验证测试邮件送达", async ({ page }) => {
			await ensureLoggedIn(page);
			await page.goto("/admin/smtp");
			await expect(
				page.getByRole("heading", { name: "SMTP 设置" }),
			).toBeVisible();

			await page.getByLabel("SMTP 主机").fill("127.0.0.1");
			await page.getByLabel("端口").fill(String(sink.port));
			await page.getByLabel("用户名").fill("");
			await page.getByLabel("密码", { exact: true }).fill("");
			await page.getByLabel("发件邮箱").fill(SMTP_FROM_EMAIL);
			await page.getByLabel("发件名称").fill("CloudStorage E2E");

			const tlsSwitch = page.getByRole("switch", { name: /SSL\/TLS/ });
			if (await tlsSwitch.isChecked()) {
				await tlsSwitch.click();
			}

			await page.getByRole("button", { name: "保存设置" }).click();
			await expect(page.getByText("SMTP 设置已保存")).toBeVisible();
			await expect(page.getByText("已配置").first()).toBeVisible();

			await page
				.getByLabel("测试收件邮箱（可选）")
				.fill("smtp-probe@e2e.local");
			await page.getByRole("button", { name: "发送测试邮件" }).click();
			await expect(
				page.locator('[data-slot="alert-title"]', {
					hasText: "测试邮件已发送",
				}),
			).toBeVisible({
				timeout: 20_000,
			});

			const mail = await sink.waitForMail({ to: "smtp-probe@e2e.local" });
			expect(mail.subject.length).toBeGreaterThan(0);
			expect(mail.text).toContain("SMTP");
		});

		test("管理员邀请 6 位 OTP：无链接输出、弱密码与 5 次错码熔断、撤销拒绝", async ({
			page,
			browser,
		}) => {
			await ensureLoggedIn(page);

			const lockEmail = `invite-lock-${RUN_TAG}@e2e.local`;
			await inviteViaUi(page, lockEmail, "熔断测试员");
			const lockMail = await sink.waitForMail({ to: lockEmail });
			const lockOtp = sink.extractOtp(lockMail);
			expect(lockMail.text).not.toMatch(/\/invite\/[A-Za-z0-9_-]{8,}/);
			expect(lockMail.html).not.toMatch(/\/invite\/[A-Za-z0-9_-]{8,}/);

			const revokeEmail = `invite-revoke-${RUN_TAG}@e2e.local`;
			await inviteViaUi(page, revokeEmail, "撤销测试员");
			const revokeMail = await sink.waitForMail({ to: revokeEmail });
			const revokeOtp = sink.extractOtp(revokeMail);

			// 创始人撤销邀请 B
			const revokeRow = page
				.locator("div, tr")
				.filter({ hasText: revokeEmail })
				.filter({ has: page.getByRole("button", { name: "撤销邀请" }) })
				.last();
			await expect(revokeRow).toBeVisible();
			await revokeRow.getByRole("button", { name: "撤销邀请" }).click();
			await page
				.getByRole("dialog")
				.getByRole("button", { name: "撤销", exact: true })
				.click();
			await expect(page.getByText("邀请已撤销")).toBeVisible();

			// 在固定 /invite 页面测试弱密码、5 次错误熔断与撤销邀请
			const guestCtx = await browser.newContext();
			const guestPage = await guestCtx.newPage();
			await guestPage.goto("/invite");

			// 弱密码被拦截
			await fillInviteForm(guestPage, {
				email: lockEmail,
				code: lockOtp,
				username: `weak_${RUN_TAG}`,
				password: "123",
			});
			await submitInviteActivation(guestPage);
			await expect(
				guestPage.getByText(/至少\s*8|无法接受邀请/).first(),
			).toBeVisible();

			// 连续 5 次错误 OTP 触发熔断
			const badOtp = wrongCodeFor(lockOtp);
			await fillInviteForm(guestPage, {
				email: lockEmail,
				code: badOtp,
				username: `lock_${RUN_TAG}`,
				password: "ValidPass123!",
			});

			for (let attempt = 1; attempt <= 5; attempt += 1) {
				const [res] = await Promise.all([
					guestPage.waitForResponse(
						(r) =>
							r.url().includes("/rpc/auth/acceptInvite") &&
							r.request().method() === "POST",
					),
					submitInviteActivation(guestPage),
				]);
				expect(res.ok()).toBe(false);
			}

			// 第 6 次即使提交正确 OTP 也已被熔断作废
			await fillOtpField(guestPage, lockOtp);
			const [lockedRes] = await Promise.all([
				guestPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/acceptInvite") &&
						r.request().method() === "POST",
				),
				submitInviteActivation(guestPage),
			]);
			expect(lockedRes.ok()).toBe(false);
			await expect(guestPage.getByText("账户已创建")).toHaveCount(0);

			// 已撤销的邀请不可激活
			await fillInviteForm(guestPage, {
				email: revokeEmail,
				code: revokeOtp,
				username: `revoked_${RUN_TAG}`,
				password: "ValidPass123!",
			});
			const [revokedRes] = await Promise.all([
				guestPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/acceptInvite") &&
						r.request().method() === "POST",
				),
				submitInviteActivation(guestPage),
			]);
			expect(revokedRes.ok()).toBe(false);
			await expect(guestPage.getByText("账户已创建")).toHaveCount(0);

			await guestCtx.close();
		});

		test("管理员邀请 6 位 OTP 激活、首登改密与非创始人 RBAC 隔离", async ({
			page,
			browser,
		}) => {
			await ensureLoggedIn(page);

			await inviteViaUi(page, primaryAdminEmail, "主测管理员");
			const mail = await sink.waitForMail({ to: primaryAdminEmail });
			const otp = sink.extractOtp(mail);
			expect(mail.text).not.toMatch(/\/invite\/[A-Za-z0-9_-]{8,}/);

			// 创建第二个普通管理员用于后续熔断隔离测试
			await inviteViaUi(page, secondaryEmail, "次测管理员");
			const secMail = await sink.waitForMail({ to: secondaryEmail });
			const secOtp = sink.extractOtp(secMail);

			// 通过固定 /invite 页面激活主测管理员
			const adminCtx = await browser.newContext();
			const adminPage = await adminCtx.newPage();
			await adminPage.goto("/invite");
			await fillInviteForm(adminPage, {
				email: primaryAdminEmail,
				code: otp,
				username: primaryUsername,
				password: primaryInitPass,
				name: "主测管理员",
			});
			const [acceptRes] = await Promise.all([
				adminPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/acceptInvite") &&
						r.request().method() === "POST",
				),
				submitInviteActivation(adminPage),
			]);
			expect(acceptRes.status()).toBe(200);
			await expect(
				adminPage.getByText(/账户已创建|已激活/).first(),
			).toBeVisible();

			// 激活次测管理员并完成首登改密
			await adminPage.goto("/invite");
			await fillInviteForm(adminPage, {
				email: secondaryEmail,
				code: secOtp,
				username: secondaryUsername,
				password: primaryInitPass,
				name: "次测管理员",
			});
			await submitInviteActivation(adminPage);
			await expect(
				adminPage.getByText(/账户已创建|已激活/).first(),
			).toBeVisible();

			await loginAs(adminPage, secondaryUsername, primaryInitPass);
			await adminPage.waitForURL("**/change-password");
			await adminPage.getByLabel("当前密码").fill(primaryInitPass);
			await adminPage.getByLabel("新密码", { exact: true }).fill(secondaryPass);
			await adminPage.getByLabel("确认新密码").fill(secondaryPass);
			await adminPage.getByRole("button", { name: "保存新密码" }).click();
			await adminPage.waitForURL("**/files");
			await adminCtx.close();

			// 登录主测管理员并完成首登改密 + RBAC 检验
			const rbacCtx = await browser.newContext();
			const rbacPage = await rbacCtx.newPage();
			await loginAs(rbacPage, primaryUsername, primaryInitPass);
			await rbacPage.waitForURL("**/change-password");
			await rbacPage.getByLabel("当前密码").fill(primaryInitPass);
			await rbacPage
				.getByLabel("新密码", { exact: true })
				.fill(primaryActivePass);
			await rbacPage.getByLabel("确认新密码").fill(primaryActivePass);
			await rbacPage.getByRole("button", { name: "保存新密码" }).click();
			await rbacPage.waitForURL("**/files");

			await rbacPage.goto("/admin/users");
			await expect(
				rbacPage.getByRole("heading", { name: "仅创始人管理员可访问" }),
			).toBeVisible();

			const adminListUrl = apiPath("/rpc/admin/list");
			const status = await rbacPage.evaluate(async (url) => {
				const res = await fetch(url, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ json: {} }),
				});
				return res.status;
			}, adminListUrl);
			expect(status).toBe(403);
			await rbacCtx.close();

			// 创始人页面中已激活账号不再处于待处理邀请
			await page.reload();
			await expect(
				page.getByRole("row", { name: new RegExp(primaryAdminEmail) }),
			).toBeVisible();
		});

		test("个人设置原地修改邮箱 6 位 OTP：5 次熔断、换绑清理旧会话、新邮箱登录与 /verify-email 提示", async ({
			browser,
		}) => {
			// 先在次测管理员上验证修改邮箱 OTP 的 5 次错误熔断
			const lockCtx = await browser.newContext();
			const lockPage = await lockCtx.newPage();
			await loginAs(lockPage, secondaryUsername, secondaryPass);
			await lockPage.waitForURL("**/files");
			await lockPage.goto("/settings/profile");

			const lockTargetEmail = `otp-sec-lock-${RUN_TAG}@e2e.local`;
			const lockForm = lockPage.locator("form").first();
			await lockForm.getByLabel("邮箱").fill(lockTargetEmail);
			await lockForm.getByLabel("当前密码").fill(secondaryPass);
			await lockForm.getByRole("button", { name: "保存资料" }).click();

			const lockEmailMail = await sink.waitForMail({ to: lockTargetEmail });
			const lockEmailOtp = sink.extractOtp(lockEmailMail);
			const wrongEmailOtp = wrongCodeFor(lockEmailOtp);

			for (let attempt = 1; attempt <= 5; attempt += 1) {
				await fillOtpField(lockPage, wrongEmailOtp);
				const [res] = await Promise.all([
					lockPage.waitForResponse(
						(r) =>
							r.url().includes("/rpc/auth/verifyEmail") &&
							r.request().method() === "POST",
					),
					lockPage
						.getByRole("button", {
							name: /确认换绑|验证邮箱|确认验证|提交验证码|验证/,
						})
						.first()
						.click(),
				]);
				expect(res.ok()).toBe(false);
			}

			// 第 6 次使用真实 OTP 应已被熔断作废
			await fillOtpField(lockPage, lockEmailOtp);
			const [burnedRes] = await Promise.all([
				lockPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/verifyEmail") &&
						r.request().method() === "POST",
				),
				lockPage
					.getByRole("button", {
						name: /确认换绑|验证邮箱|确认验证|提交验证码|验证/,
					})
					.first()
					.click(),
			]);
			expect(burnedRes.ok()).toBe(false);
			await lockCtx.close();

			// 并发双会话验证换绑成功与旧会话清理
			const ctx1 = await browser.newContext();
			const ctx2 = await browser.newContext();
			const page1 = await ctx1.newPage();
			const page2 = await ctx2.newPage();

			await loginAs(page1, primaryAdminEmail, primaryActivePass);
			await page1.waitForURL("**/files");
			await loginAs(page2, primaryAdminEmail, primaryActivePass);
			await page2.waitForURL("**/files");

			await page1.goto("/settings/profile");
			const profileForm = page1.locator("form").first();
			await profileForm.getByLabel("邮箱").fill(primaryAdminNewEmail);
			await profileForm.getByLabel("当前密码").fill(primaryActivePass);
			await profileForm.getByRole("button", { name: "保存资料" }).click();

			const changeMail = await sink.waitForMail({ to: primaryAdminNewEmail });
			const emailOtp = sink.extractOtp(changeMail);
			expect(changeMail.text).not.toMatch(/\/verify-email\?token=/);
			expect(changeMail.html).not.toMatch(/\/verify-email\?token=/);

			await fillOtpField(page1, emailOtp);
			const [verifyRes] = await Promise.all([
				page1.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/verifyEmail") &&
						r.request().method() === "POST",
				),
				page1
					.getByRole("button", {
						name: /确认换绑|验证邮箱|确认验证|提交验证码|验证/,
					})
					.first()
					.click(),
			]);
			expect(verifyRes.status()).toBe(200);

			// 对端会话应立即失效，刷新跳转到 /login
			await page2.reload();
			await page2.waitForURL(/\/login/, { timeout: 20_000 });

			// 旧邮箱不可登录，新邮箱可登录且展示已验证
			await loginAs(page2, primaryAdminEmail, primaryActivePass);
			await expect(page2.getByText("用户名或密码错误")).toBeVisible();

			await loginAs(page2, primaryAdminNewEmail, primaryActivePass);
			await page2.waitForURL("**/files");
			await page2.goto("/settings/profile");
			await expect(page2.getByText(primaryAdminNewEmail).first()).toBeVisible();
			await expect(page2.getByText("邮箱已验证").first()).toBeVisible();

			// 访问旧 /verify-email 页面应展示去链接引导或干净跳转，无 500 错误
			await page2.goto("/verify-email");
			await expect(page2.locator("body")).not.toContainText(
				/Application error|Internal Server Error|500/,
			);

			await ctx1.close();
			await ctx2.close();
		});

		test("找回与重置密码 6 位 OTP：防枚举、60 秒冷却、重发作废旧码、5 次熔断、会话清理与审计", async ({
			page,
			browser,
		}) => {
			test.setTimeout(150_000);

			// 1. 防枚举：未知邮箱静默成功且不发邮件
			await page.goto("/forgot-password");
			const unknownEmail = `unknown-${RUN_TAG}@e2e.local`;
			await fillEmailField(page, unknownEmail);
			const [forgotUnknownRes] = await Promise.all([
				page.waitForResponse(
					(res) =>
						res.url().includes("/rpc/auth/requestPasswordReset") &&
						res.request().method() === "POST",
				),
				page
					.getByRole("button", { name: /发送验证码|发送重置|发送/ })
					.first()
					.click(),
			]);
			expect(forgotUnknownRes.status()).toBe(200);
			await expect(page.getByText(/请检查邮箱|已发送/).first()).toBeVisible();
			await page.waitForTimeout(1500);
			expect(
				sink.allMessages.filter((m) =>
					m.rcptTo.some((addr) => addr.toLowerCase() === unknownEmail),
				),
			).toHaveLength(0);

			// 2. 在次测管理员上验证 5 次错误 OTP 熔断
			const lockResetCtx = await browser.newContext();
			const lockResetPage = await lockResetCtx.newPage();
			await lockResetPage.goto("/forgot-password");
			await fillEmailField(lockResetPage, secondaryEmail);
			await lockResetPage
				.getByRole("button", { name: /发送验证码|发送重置|发送/ })
				.first()
				.click();
			const secResetMail = await sink.waitForMail({ to: secondaryEmail });
			const secResetOtp = sink.extractOtp(secResetMail);
			const wrongResetOtp = wrongCodeFor(secResetOtp);

			await openResetPasswordPage(lockResetPage, secondaryEmail);
			for (let attempt = 1; attempt <= 5; attempt += 1) {
				const [res] = await Promise.all([
					lockResetPage.waitForResponse(
						(r) =>
							r.url().includes("/rpc/auth/resetPassword") &&
							r.request().method() === "POST",
					),
					submitResetPasswordForm(lockResetPage, {
						email: secondaryEmail,
						code: wrongResetOtp,
						newPassword: "LockResetPass789!",
					}),
				]);
				expect(res.ok()).toBe(false);
			}
			// 第 6 次使用真实 OTP 也被熔断拒绝
			const [lockedResetRes] = await Promise.all([
				lockResetPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/resetPassword") &&
						r.request().method() === "POST",
				),
				submitResetPasswordForm(lockResetPage, {
					email: secondaryEmail,
					code: secResetOtp,
					newPassword: "LockResetPass789!",
				}),
			]);
			expect(lockedResetRes.ok()).toBe(false);
			await lockResetCtx.close();

			// 3. 在主测管理员保持活跃会话的前提下验证冷却、重发作废与重置清理会话
			const activeCtx = await browser.newContext();
			const activePage = await activeCtx.newPage();
			await loginAs(activePage, primaryAdminNewEmail, primaryActivePass);
			await activePage.waitForURL("**/files");

			const resetCtx = await browser.newContext();
			const resetPage = await resetCtx.newPage();
			await resetPage.goto("/forgot-password");
			await fillEmailField(resetPage, primaryAdminNewEmail);
			await resetPage
				.getByRole("button", { name: /发送验证码|发送重置|发送/ })
				.first()
				.click();

			const resetMail1 = await sink.waitForMail({ to: primaryAdminNewEmail });
			const resetOtp1 = sink.extractOtp(resetMail1);
			expect(resetMail1.text).not.toMatch(/\/reset-password\?token=/);
			expect(resetMail1.html).not.toMatch(/\/reset-password\?token=/);

			// 60 秒冷却期内重复请求应返回 429 且不发第二封邮件
			const cooldownRes = await resetPage.request.post(
				apiPath("/rpc/auth/requestPasswordReset"),
				{
					headers: { "Content-Type": "application/json" },
					data: JSON.stringify({ json: { email: primaryAdminNewEmail } }),
				},
			);
			expect(cooldownRes.status()).toBe(429);

			// 等待冷却结束（61s）后重发新验证码
			await resetPage.waitForTimeout(61_000);
			const resendRes = await resetPage.request.post(
				apiPath("/rpc/auth/requestPasswordReset"),
				{
					headers: { "Content-Type": "application/json" },
					data: JSON.stringify({ json: { email: primaryAdminNewEmail } }),
				},
			);
			expect(resendRes.status()).toBe(200);
			const resetMail2 = await sink.waitForMail({ to: primaryAdminNewEmail });
			const resetOtp2 = sink.extractOtp(resetMail2);

			// 重发后旧 OTP 立即作废
			await openResetPasswordPage(resetPage, primaryAdminNewEmail);
			const [oldOtpRes] = await Promise.all([
				resetPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/resetPassword") &&
						r.request().method() === "POST",
				),
				submitResetPasswordForm(resetPage, {
					email: primaryAdminNewEmail,
					code: resetOtp1,
					newPassword: primaryResetPass,
				}),
			]);
			expect(oldOtpRes.ok()).toBe(false);

			// 使用最新 OTP 重置成功
			const [newOtpRes] = await Promise.all([
				resetPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/resetPassword") &&
						r.request().method() === "POST",
				),
				submitResetPasswordForm(resetPage, {
					email: primaryAdminNewEmail,
					code: resetOtp2,
					newPassword: primaryResetPass,
				}),
			]);
			expect(newOtpRes.status()).toBe(200);
			await expect(
				resetPage.getByText(/密码已更新|密码已重置/).first(),
			).toBeVisible();

			// 旧会话刷新即失效
			await activePage.reload();
			await activePage.waitForURL(/\/login/, { timeout: 20_000 });

			// 旧密码拒绝，新密码登录成功
			await loginAs(activePage, primaryAdminNewEmail, primaryActivePass);
			await expect(activePage.getByText("用户名或密码错误")).toBeVisible();

			await loginAs(activePage, primaryAdminNewEmail, primaryResetPass);
			await activePage.waitForURL("**/files");

			await activeCtx.close();
			await resetCtx.close();

			// 4. 创始人查看审计日志记录完整
			const founderCtx = await browser.newContext();
			const founderPage = await founderCtx.newPage();
			await loginAs(founderPage, FOUNDER.username, FOUNDER.password);
			await founderPage.waitForURL("**/files");
			await founderPage.goto("/admin/audit");
			await expect(
				founderPage.getByRole("heading", { name: "审计日志" }),
			).toBeVisible();
			await expect(founderPage.getByRole("row").nth(1)).toBeVisible({
				timeout: 20_000,
			});

			for (const action of ["auth.verify_email", "auth.password_reset"]) {
				await founderPage.getByLabel("动作").selectOption(action);
				await expect(founderPage.getByRole("row").nth(1)).toBeVisible({
					timeout: 15_000,
				});
			}

			await founderCtx.close();
		});

		test("跨用途 OTP 隔离：change_email 与 password_reset 互不作废", async ({
			page,
			browser,
		}) => {
			await ensureLoggedIn(page);

			const crossEmail = `otp-cross-${RUN_TAG}@e2e.local`;
			const crossNewEmail = `otp-cross-new-${RUN_TAG}@e2e.local`;
			const crossUsername = `otpcross_${RUN_TAG}`;
			const crossInitPass = "CrossInitPass123!";
			const crossActivePass = "CrossActivePass123!";
			const crossResetPass = "CrossResetPass456!";

			await inviteViaUi(page, crossEmail, "跨用途隔离测试员");
			const inviteMail = await sink.waitForMail({ to: crossEmail });
			const inviteOtp = sink.extractOtp(inviteMail);

			const crossCtx = await browser.newContext();
			const crossPage = await crossCtx.newPage();
			await crossPage.goto("/invite");
			await fillInviteForm(crossPage, {
				email: crossEmail,
				code: inviteOtp,
				username: crossUsername,
				password: crossInitPass,
				name: "跨用途隔离测试员",
			});
			const [acceptRes] = await Promise.all([
				crossPage.waitForResponse(
					(r) =>
						r.url().includes("/rpc/auth/acceptInvite") &&
						r.request().method() === "POST",
				),
				submitInviteActivation(crossPage),
			]);
			expect(acceptRes.status()).toBe(200);

			await loginAs(crossPage, crossUsername, crossInitPass);
			await crossPage.waitForURL("**/change-password");
			await crossPage.getByLabel("当前密码").fill(crossInitPass);
			await crossPage
				.getByLabel("新密码", { exact: true })
				.fill(crossActivePass);
			await crossPage.getByLabel("确认新密码").fill(crossActivePass);
			await crossPage.getByRole("button", { name: "保存新密码" }).click();
			await crossPage.waitForURL("**/files");

			// 1. 发起换绑邮箱，为 crossNewEmail 生成有效 change_email OTP
			await crossPage.goto("/settings/profile");
			const profileForm = crossPage.locator("form").first();
			await profileForm.getByLabel("邮箱").fill(crossNewEmail);
			await profileForm.getByLabel("当前密码").fill(crossActivePass);
			await profileForm.getByRole("button", { name: "保存资料" }).click();

			const changeMail = await sink.waitForMail({ to: crossNewEmail });
			const changeOtp = sink.extractOtp(changeMail);

			// 2. 对同一新邮箱 crossNewEmail 与同一管理员当前邮箱 crossEmail 调用 requestPasswordReset，
			//    不应作废尚未使用的 change_email OTP
			const targetResetReq = await crossPage.request.post(
				apiPath("/rpc/auth/requestPasswordReset"),
				{
					headers: { "Content-Type": "application/json" },
					data: JSON.stringify({ json: { email: crossNewEmail } }),
				},
			);
			expect(targetResetReq.status()).toBe(200);

			const selfResetReq = await crossPage.request.post(
				apiPath("/rpc/auth/requestPasswordReset"),
				{
					headers: { "Content-Type": "application/json" },
					data: JSON.stringify({ json: { email: crossEmail } }),
				},
			);
			expect(selfResetReq.status()).toBe(200);
			const resetMail = await sink.waitForMail({ to: crossEmail });
			const resetOtp = sink.extractOtp(resetMail);

			// 3. password_reset 仍可正常完成（未被 change_email 阻塞）
			const resetRes = await crossPage.request.post(
				apiPath("/rpc/auth/resetPassword"),
				{
					headers: { "Content-Type": "application/json" },
					data: JSON.stringify({
						json: {
							email: crossEmail,
							code: resetOtp,
							newPassword: crossResetPass,
						},
					}),
				},
			);
			expect(resetRes.status()).toBe(200);

			// 4. 重置密码并重新登录后，先前未使用的 change_email OTP 依然有效
			await loginAs(crossPage, crossEmail, crossResetPass);
			await crossPage.waitForURL("**/files");

			const verifyRes = await crossPage.request.post(
				apiPath("/rpc/auth/verifyEmail"),
				{
					headers: { "Content-Type": "application/json" },
					data: JSON.stringify({
						json: {
							email: crossNewEmail,
							code: changeOtp,
						},
					}),
				},
			);
			expect(verifyRes.status()).toBe(200);

			await crossPage.reload();
			await crossPage.waitForURL(/\/login/, { timeout: 20_000 });
			await loginAs(crossPage, crossNewEmail, crossResetPass);
			await crossPage.waitForURL("**/files");

			await crossCtx.close();
		});
	});
