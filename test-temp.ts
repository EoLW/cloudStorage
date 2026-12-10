import { existsSync, mkdirSync } from "node:fs";

/** 覆盖测试临时目录的环境变量；未设置时 Windows 上优先使用 D:\tmp。 */
export const TEST_TMP_ENV = "CLOUDSTORAGE_TEST_TMP";

/**
 * 把当前进程（以及随后 fork 的测试 worker）的临时目录指向 D:\tmp，
 * 避开 C:\ 用户临时目录上的 ACL 拒绝。目录不存在或不可写时保持系统默认值。
 */
export function configureTestTempDir(): string | undefined {
	const configured = process.env[TEST_TMP_ENV]?.trim();
	let dir = configured;
	if (!dir && process.platform === "win32" && existsSync("D:\\tmp")) {
		dir = "D:\\tmp";
	}
	if (!dir) return undefined;
	try {
		mkdirSync(dir, { recursive: true });
		process.env.TMP = dir;
		process.env.TEMP = dir;
		return dir;
	} catch {
		return undefined;
	}
}
