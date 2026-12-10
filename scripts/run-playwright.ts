import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { configureTestTempDir } from "../test-temp";

/**
 * Playwright 在加载配置文件之前就会创建 transform cache，所以临时目录必须在启动
 * Playwright 进程之前设置好；此时配置文件里的 configureTestTempDir 还来不及执行。
 */
const tmpDir = configureTestTempDir();
const binName = process.platform === "win32" ? "playwright.exe" : "playwright";
const localBin = join(process.cwd(), "node_modules", ".bin", binName);
const command = existsSync(localBin) ? localBin : "playwright";

const result = spawnSync(command, process.argv.slice(2), {
	cwd: process.cwd(),
	env: process.env,
	stdio: "inherit",
});

if (result.error) {
	console.error(
		`[test:e2e] 无法启动 Playwright（临时目录：${tmpDir ?? "系统默认"}）：${result.error.message}`,
	);
	process.exit(1);
}
process.exit(result.status ?? 1);
