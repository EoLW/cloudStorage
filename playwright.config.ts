import { defineConfig, devices } from "@playwright/test";

import { configureTestTempDir } from "./test-temp";

configureTestTempDir();

const WEB_URL = process.env.E2E_WEB_URL ?? "http://localhost:3001";

export default defineConfig({
	testDir: "./tests/e2e",
	globalSetup: "./tests/e2e/global-setup.ts",
	timeout: 90_000,
	expect: { timeout: 15_000 },
	fullyParallel: false,
	workers: 1,
	// 本地失败不重试；CI 重试一次，并用 trace、截图、JSON 与 HTML 报告保留证据。
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI
		? [
				["list"],
				["json", { outputFile: "test-results/e2e-report.json" }],
				["html", { outputFolder: "playwright-report", open: "never" }],
			]
		: [["list"]],
	use: {
		baseURL: WEB_URL,
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
		video: "off",
		locale: "zh-CN",
		timezoneId: "Asia/Shanghai",
	},
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
