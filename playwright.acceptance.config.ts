import { defineConfig, devices } from "@playwright/test";
import { acceptanceEnv } from "./scripts/lib/acceptance-env";
import { configureTestTempDir } from "./test-temp";

configureTestTempDir();

export default defineConfig({
	testDir: "./tests/acceptance",
	testMatch: "release-acceptance.spec.ts",
	outputDir: "test-results/acceptance-playwright",
	workers: 1,
	fullyParallel: false,
	retries: 0,
	timeout: 150_000,
	expect: { timeout: 15_000 },
	reporter: [
		["list"],
		["html", { outputFolder: "playwright-report/acceptance", open: "never" }],
	],
	use: {
		actionTimeout: 12_000,
		baseURL: acceptanceEnv().web,
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
		locale: "zh-CN",
		timezoneId: "Asia/Shanghai",
	},
	projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
