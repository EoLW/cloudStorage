import { resolveRootDir } from "./lib/env";
import { runCommand } from "./lib/exec";
import { writeStderr, writeStdout } from "./lib/stdio";

/**
 * 把仓库内 .githooks 设置为 git 的钩子目录（bun install 的 prepare 阶段调用）。
 *
 * 约束：
 * - 无 git 仓库（如打包产物目录）时静默跳过；
 * - CI 环境静默跳过，避免在共享 runner 上改仓库配置；
 * - 任何失败只提示、不抛错：钩子是开发体验增强，不能让 bun install 失败。
 */

const HOOKS_PATH = ".githooks";

/** 是否运行在 CI：这些环境不修改 git 配置。 */
function isCiEnvironment(env: NodeJS.ProcessEnv): boolean {
	return Boolean(
		env.CI ||
			env.GITHUB_ACTIONS ||
			env.GITLAB_CI ||
			env.BUILDKITE ||
			env.TF_BUILD,
	);
}

async function main(): Promise<void> {
	const root = resolveRootDir();
	if (isCiEnvironment(process.env) || process.argv.includes("--skip")) {
		return;
	}
	const inside = await runCommand(
		"git",
		["rev-parse", "--is-inside-work-tree"],
		{
			cwd: root,
			mode: "capture",
		},
	);
	if (inside.code !== 0 || inside.stdout.trim() !== "true") {
		return;
	}
	const current = await runCommand(
		"git",
		["config", "--get", "core.hooksPath"],
		{
			cwd: root,
			mode: "capture",
		},
	);
	if (current.code === 0 && current.stdout.trim() === HOOKS_PATH) {
		writeStdout(`✓ 仓库内提交钩子已启用（core.hooksPath=${HOOKS_PATH}）\n`);
		return;
	}
	const result = await runCommand(
		"git",
		["config", "core.hooksPath", HOOKS_PATH],
		{ cwd: root, mode: "capture" },
	);
	if (result.code !== 0) {
		const detail = `${result.stderr}\n${result.stdout}`.trim();
		writeStderr(
			`! 无法启用仓库内提交钩子（不影响依赖安装）：${detail || "未知错误"}\n`,
		);
		return;
	}
	writeStdout(
		"✓ 已启用仓库内提交钩子：core.hooksPath=" +
			HOOKS_PATH +
			"（提交时可 --no-verify 绕过，CI 仍是最终守卫）\n",
	);
}

void main().catch((error: unknown) => {
	// 钩子安装失败不能阻断 bun install：只提示一行，不设置退出码。
	const message = error instanceof Error ? error.message : String(error);
	writeStderr(
		"! 提交钩子安装跳过（不影响依赖安装）：" +
			(message.split(/\r?\n/)[0] ?? "") +
			"\n",
	);
});
