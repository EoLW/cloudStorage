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
	retries: 0,
	reporter: [["list"]],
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
