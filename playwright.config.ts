import { defineConfig, devices } from "@playwright/test";

import { configureTestTempDir } from "./test-temp";

configureTestTempDir();

// 默认用 127.0.0.1 而不是 localhost：生产模式的 Next/Hono 监听 IPv4，
// 而 Node 26 会把 localhost 优先解析为 ::1，导致连接被拒。
const WEB_URL = process.env.E2E_WEB_URL ?? "http://127.0.0.1:3001";

export default defineConfig({
	testDir: "./tests/e2e",
	// 日志写在 test-results/logs；把 Playwright 自己的产物放到子目录，
	// 避免它在开跑时清空 test-results 连日志一起删掉。
	outputDir: "./test-results/artifacts",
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
