import { existsSync } from "node:fs";
import { join } from "node:path";

import { configureTestTempDir } from "../test-temp";
import { writeStderr } from "./lib/stdio";
import { formatFailureNotice, runWithLogCapture } from "./log-capture";

/**
 * Playwright 入口：把输出同时写入固定日志文件 `e2e.log`（`[e2e] ` 前缀）
 * 并转发终端；失败时在终端末尾打印日志绝对路径，退出码原样透传。
 *
 * Playwright 在加载配置文件之前就会创建 transform cache，所以临时目录必须
 * 在启动 Playwright 进程之前设置好；此时配置文件里的 configureTestTempDir
 * 还来不及执行。
 */
const tmpDir = configureTestTempDir();
const binName = process.platform === "win32" ? "playwright.exe" : "playwright";
const localBin = join(process.cwd(), "node_modules", ".bin", binName);
const command = existsSync(localBin) ? localBin : "playwright";

try {
	const result = await runWithLogCapture({
		name: "e2e",
		log: "e2e.log",
		command,
		args: process.argv.slice(2),
		cwd: process.cwd(),
		env: process.env,
	});
	if (result.code !== 0) {
		writeStderr(`${formatFailureNotice(result)}\n`);
	}
	process.exit(result.code ?? 1);
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	writeStderr(
		`[test:e2e] 无法启动 Playwright（临时目录：${tmpDir ?? "系统默认"}）：${message}\n`,
	);
	process.exit(1);
}
