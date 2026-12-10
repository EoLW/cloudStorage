import { mkdirSync } from "node:fs";

/** 覆盖测试临时目录的环境变量；未设置时 Windows 使用 {@link WINDOWS_DEFAULT_TEST_TMP}。 */
export const TEST_TMP_ENV = "CLOUDSTORAGE_TEST_TMP";

/**
 * Windows 上的默认测试临时目录。
 * 项目测试（Vitest / Playwright / 测试脚本）统一落在这里，避开用户 Temp 目录上的 ACL 拒绝。
 */
export const WINDOWS_DEFAULT_TEST_TMP = "D:\\tmp";

/** 解析测试临时目录：显式环境变量优先，其次 Windows 默认值；其他平台返回 undefined 保持系统默认。 */
export function resolveTestTempDir(): string | undefined {
	const configured = process.env[TEST_TMP_ENV]?.trim();
	if (configured) return configured;
	if (process.platform === "win32") return WINDOWS_DEFAULT_TEST_TMP;
	return undefined;
}

/**
 * 把 TMP / TEMP / TMPDIR 指向测试临时目录，并确保目录存在。
 * 目录不可写时返回 undefined，调用方保持系统默认值。
 */
export function applyTestTempEnv(
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const dir = resolveTestTempDir();
	if (!dir) return undefined;
	try {
		mkdirSync(dir, { recursive: true });
		env.TMP = dir;
		env.TEMP = dir;
		env.TMPDIR = dir;
		return dir;
	} catch {
		return undefined;
	}
}

/**
 * 把当前进程（以及随后 fork 的测试 worker）的临时目录指向测试临时目录。
 * Vitest 与 Playwright 的配置文件在加载时调用；需要更早生效的 Playwright 由
 * `scripts/run-playwright.ts` 在启动子进程前调用 {@link applyTestTempEnv}。
 */
export function configureTestTempDir(): string | undefined {
	return applyTestTempEnv(process.env);
}
