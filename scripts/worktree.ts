import { copyFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

import {
	createReporter,
	EXIT_USAGE,
	formatDuration,
	parseJsonFlag,
} from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import {
	bunExecutable,
	type CommandResult,
	type OutputMode,
	runCommand,
} from "./lib/exec";
import { writeStderr, writeStdout } from "./lib/stdio";

/**
 * 工作树引导：从 integration/* 基准分支创建独立工作树，复制根 .env，
 * 并在工作树内完成依赖安装与类型检查自检。
 *
 * 约定：
 * - 所有校验（目标路径、分支、.env、基准分支）都在创建任何东西之前完成，
 *   校验失败时仓库与目标目录保持原样，不留半成品。
 * - 自检失败即命令失败，但不清理工作树，保留现场供排查（清理由人工负责）。
 * - 退出码：0 成功、1 创建或自检失败、2 参数用法错误。
 */

const DEFAULT_BASE = "integration/dev-environment-hardening";
const INTEGRATION_PREFIX = "integration/";
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const CHECK_TYPES_TIMEOUT_MS = 10 * 60_000;

const USAGE = `用法：bun run worktree:bootstrap -- --path <目标目录> --branch <新分支> [选项]

从集成分支创建独立 git 工作树，复制根 .env，并在工作树内执行依赖安装与类型检查自检。
本命令只负责引导，不清理已创建的工作树。

必填：
  --path <目录>       工作树目标目录；已存在时报错，不会覆盖
  --branch <分支>     新分支名；已存在时报错

可选：
  --base <分支>       基准分支，默认 ${DEFAULT_BASE}
                      必须是 integration/* 且已存在的分支
  --skip-install      跳过 bun install --frozen-lockfile（依赖已预装时使用）
                      类型检查自检仍会执行
  --json              机器可读输出：stdout 只有一行 JSON，进度信息写入 stderr
  --help, -h          显示本帮助

示例：
  bun run worktree:bootstrap -- --path ../cloudstorage-worktrees/08-worktree-bootstrap --branch ticket/08-worktree-bootstrap
  bun run worktree:bootstrap -- --path D:/tmp/wt --branch ticket/demo --json --skip-install
`;

interface Problem {
	code: string;
	message: string;
	fix: string;
}

interface BootstrapOptions {
	/** 工作树目标目录（可为相对路径）。 */
	path: string;
	/** 新分支名。 */
	branch: string;
	/** 基准分支，必须是 integration/*。 */
	base: string;
	/** 跳过依赖安装（测试或依赖已预装时使用）。 */
	skipInstall: boolean;
}

interface StepRecord {
	id: string;
	label: string;
	ok: boolean;
	durationMs: number;
	skipped?: boolean;
}

type ParseResult =
	| { kind: "help" }
	| { kind: "options"; options: BootstrapOptions }
	| { kind: "error"; message: string };

/** 解析命令行参数（--json 已由 parseJsonFlag 剥离）。 */
function parseArgs(args: readonly string[]): ParseResult {
	let path: string | undefined;
	let branch: string | undefined;
	let base = DEFAULT_BASE;
	let skipInstall = false;

	const readValue = (
		flag: "--path" | "--branch" | "--base",
		value: string | undefined,
	): string | ParseResult => {
		if (value === undefined || value === "" || value.startsWith("--")) {
			return { kind: "error", message: `参数 ${flag} 缺少值` };
		}
		return value;
	};

	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--help" || arg === "-h") {
			return { kind: "help" };
		}
		if (arg === "--skip-install") {
			skipInstall = true;
			continue;
		}
		if (arg === "--path" || arg === "--branch" || arg === "--base") {
			const value = readValue(arg, args[index + 1]);
			if (typeof value !== "string") return value;
			if (arg === "--path") path = value;
			if (arg === "--branch") branch = value;
			if (arg === "--base") base = value;
			index += 1;
			continue;
		}
		const matched = /^--(path|branch|base)=(.*)$/.exec(arg);
		if (matched) {
			const flag = `--${matched[1]}` as "--path" | "--branch" | "--base";
			const value = readValue(flag, matched[2]);
			if (typeof value !== "string") return value;
			if (flag === "--path") path = value;
			if (flag === "--branch") branch = value;
			if (flag === "--base") base = value;
			continue;
		}
		return { kind: "error", message: `不支持的参数：${arg}` };
	}

	if (!path) {
		return {
			kind: "error",
			message: "缺少必填参数 --path <目标目录>",
		};
	}
	if (!branch) {
		return {
			kind: "error",
			message: "缺少必填参数 --branch <新分支>",
		};
	}
	return {
		kind: "options",
		options: { path, branch, base, skipInstall },
	};
}

/** 从命令结果中提取一行人类可读的失败原因。 */
function commandFailureDetail(result: CommandResult): string {
	if (result.timedOut) return "执行超时";
	const line = `${result.stderr}\n${result.stdout}`
		.split(/\r?\n/)
		.map((value) => value.trim())
		.find(Boolean);
	return line
		? `退出码 ${result.code ?? "未知"}：${line}`
		: `退出码 ${result.code ?? "未知"}`;
}

/**
 * 在任何创建动作之前完成全部校验。
 *
 * 返回 git 仓库根目录（解析后的绝对路径）与校验问题列表；问题非空时只报告、不执行。
 */
async function validate(
	options: BootstrapOptions,
	rootDir: string,
): Promise<{ root: string; target: string; problems: Problem[] }> {
	const problems: Problem[] = [];
	const target = resolve(rootDir, options.path);

	const repo = await runCommand("git", ["rev-parse", "--show-toplevel"], {
		cwd: rootDir,
		mode: "capture",
		timeoutMs: 15_000,
	});
	if (repo.code !== 0) {
		problems.push({
			code: "repo-missing",
			message: `当前目录不是 git 仓库：${rootDir}`,
			fix: "在仓库根目录执行命令，或设置 CLOUDSTORAGE_ROOT 指向仓库根目录",
		});
		return { root: rootDir, target, problems };
	}
	const root = resolve(repo.stdout.trim());
	const envPath = join(root, ".env");

	if (existsSync(target)) {
		problems.push({
			code: "path-exists",
			message: `目标路径已存在：${target}`,
			fix: '换一个不存在的目标路径；本命令不覆盖已有目录，需要清理时手动执行 git worktree remove "<目标目录>"',
		});
	}
	if (!existsSync(envPath)) {
		problems.push({
			code: "env-missing",
			message: `仓库根目录缺少 .env：${envPath}`,
			fix: `把主仓库的 .env 复制到 ${envPath}，或按 .env.schema 生成（参见 README 环境配置）`,
		});
	}

	const branchExists = await runCommand(
		"git",
		["rev-parse", "--verify", "--quiet", `refs/heads/${options.branch}`],
		{ cwd: root, mode: "capture", timeoutMs: 15_000 },
	);
	if (branchExists.code === 0) {
		problems.push({
			code: "branch-exists",
			message: `分支已存在：${options.branch}`,
			fix: `换一个新分支名，或先在仓库根执行 git branch -D ${options.branch} 删除后重试（会丢失该分支未合并的提交）`,
		});
	}

	const baseIsIntegration = options.base.startsWith(INTEGRATION_PREFIX);
	if (!baseIsIntegration) {
		problems.push({
			code: "base-not-integration",
			message: `基准分支必须位于 integration/*：${options.base}`,
			fix: `用 --base 指定集成分支，默认 ${DEFAULT_BASE}`,
		});
	} else {
		const baseExists = await runCommand(
			"git",
			["rev-parse", "--verify", "--quiet", `refs/heads/${options.base}`],
			{ cwd: root, mode: "capture", timeoutMs: 15_000 },
		);
		if (baseExists.code !== 0) {
			problems.push({
				code: "base-missing",
				message: `基准分支不存在：${options.base}`,
				fix: `先创建或拉取该集成分支：git branch ${options.base} <基线提交>`,
			});
		}
	}

	return { root, target, problems };
}

async function main(): Promise<void> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	const reporter = createReporter({ json });
	const parsed = parseArgs(args);

	if (parsed.kind === "help") {
		writeStdout(USAGE);
		return;
	}
	if (parsed.kind === "error") {
		reporter.fail("参数错误", parsed.message);
		reporter.info("运行 bun run worktree:bootstrap -- --help 查看用法。");
		if (json) {
			writeStdout(
				`${JSON.stringify({ ok: false, phase: "usage", error: parsed.message })}\n`,
			);
		}
		process.exit(EXIT_USAGE);
	}

	const options = parsed.options;
	const startedAt = Date.now();
	const rootDir = resolveRootDir();
	const steps: StepRecord[] = [];
	const mode: OutputMode = json ? "tee-stderr" : "tee";

	const finishStepFailure = (
		failedStep: string,
		message: string,
		fix: string,
		target: string,
		commit: string | null,
	): never => {
		const durationMs = Date.now() - startedAt;
		reporter.info("");
		reporter.info(
			`工作树保留在 ${target}（便于排查），排查后可执行 git worktree remove "${target}" 清理。`,
		);
		return reporter.finish({
			ok: false,
			phase: "steps",
			failedStep,
			path: target,
			branch: options.branch,
			base: options.base,
			commit,
			steps,
			durationMs,
			error: message,
			problems: [{ code: failedStep, message, fix }],
		});
	};

	reporter.step("校验参数与仓库状态");
	const { root, target, problems } = await validate(options, rootDir);
	if (problems.length > 0) {
		for (const problem of problems) {
			reporter.fail(problem.message, undefined, problem.fix);
		}
		reporter.info("");
		reporter.info("校验未通过，未创建任何工作树或分支。");
		reporter.finish({
			ok: false,
			phase: "validate",
			problems,
			durationMs: Date.now() - startedAt,
		});
	}
	reporter.ok("校验通过", `目标路径 ${target}`);

	reporter.step("引导工作树");
	const worktreeStartedAt = Date.now();
	const addResult = await runCommand(
		"git",
		["worktree", "add", target, "-b", options.branch, options.base],
		{ cwd: root, mode },
	);
	if (addResult.code !== 0) {
		const label = "创建工作树";
		steps.push({
			id: "worktree",
			label,
			ok: false,
			durationMs: Date.now() - worktreeStartedAt,
		});
		const detail = commandFailureDetail(addResult);
		reporter.fail(label, detail, undefined);
		finishStepFailure(
			"worktree",
			`${label}失败：${detail}`,
			"确认目标路径、分支名与基准分支有效；若目录已被部分创建，可用 git worktree remove 清理后重试",
			target,
			null,
		);
	}
	const commitResult = await runCommand("git", ["rev-parse", "HEAD"], {
		cwd: target,
		mode: "capture",
		timeoutMs: 15_000,
	});
	if (commitResult.code !== 0) {
		const label = "读取工作树提交";
		steps.push({
			id: "worktree",
			label,
			ok: false,
			durationMs: Date.now() - worktreeStartedAt,
		});
		const detail = commandFailureDetail(commitResult);
		reporter.fail(label, detail);
		finishStepFailure(
			"worktree",
			`${label}失败：${detail}`,
			`工作树已创建但无法读取提交，手动执行 git -C "${target}" rev-parse HEAD 排查`,
			target,
			null,
		);
	}
	const commit = commitResult.stdout.trim();
	steps.push({
		id: "worktree",
		label: "创建工作树",
		ok: true,
		durationMs: Date.now() - worktreeStartedAt,
	});
	reporter.ok(
		"创建工作树",
		`${formatDuration(steps.at(-1)?.durationMs ?? 0)}，提交 ${commit.slice(0, 8)}`,
	);

	const envStartedAt = Date.now();
	try {
		copyFileSync(join(root, ".env"), join(target, ".env"));
		steps.push({
			id: "env",
			label: "复制根 .env",
			ok: true,
			durationMs: Date.now() - envStartedAt,
		});
		reporter.ok("复制根 .env", formatDuration(steps.at(-1)?.durationMs ?? 0));
	} catch (error) {
		const durationMs = Date.now() - envStartedAt;
		const message = error instanceof Error ? error.message : String(error);
		steps.push({ id: "env", label: "复制根 .env", ok: false, durationMs });
		reporter.fail("复制根 .env", message);
		finishStepFailure(
			"env",
			`复制根 .env 失败：${message}`,
			"检查工作树目录权限；根目录 .env 未被修改",
			target,
			commit,
		);
	}

	if (options.skipInstall) {
		steps.push({
			id: "install",
			label: "安装依赖",
			ok: true,
			durationMs: 0,
			skipped: true,
		});
		reporter.warn(
			"安装依赖",
			"已按 --skip-install 跳过 bun install --frozen-lockfile（类型检查仍会执行）",
		);
	} else {
		const installStartedAt = Date.now();
		const installResult = await runCommand(
			bunExecutable(),
			["install", "--frozen-lockfile"],
			{ cwd: target, mode, timeoutMs: INSTALL_TIMEOUT_MS },
		);
		const durationMs = Date.now() - installStartedAt;
		if (installResult.code !== 0) {
			const detail = commandFailureDetail(installResult);
			steps.push({
				id: "install",
				label: "安装依赖",
				ok: false,
				durationMs,
			});
			reporter.fail("安装依赖", detail);
			finishStepFailure(
				"install",
				`安装依赖失败：${detail}`,
				"进入工作树运行 bun install --frozen-lockfile 查看完整错误；确认 bun.lock 与 package.json 一致",
				target,
				commit,
			);
		}
		steps.push({ id: "install", label: "安装依赖", ok: true, durationMs });
		reporter.ok("安装依赖", formatDuration(durationMs));
	}

	const checkTypesStartedAt = Date.now();
	const checkTypesResult = await runCommand(
		bunExecutable(),
		["run", "check-types"],
		{ cwd: target, mode, timeoutMs: CHECK_TYPES_TIMEOUT_MS },
	);
	const checkTypesDurationMs = Date.now() - checkTypesStartedAt;
	if (checkTypesResult.code !== 0) {
		const detail = commandFailureDetail(checkTypesResult);
		steps.push({
			id: "check-types",
			label: "类型检查自检",
			ok: false,
			durationMs: checkTypesDurationMs,
		});
		reporter.fail("类型检查自检", detail);
		finishStepFailure(
			"check-types",
			`类型检查自检失败：${detail}`,
			"进入工作树运行 bun run check-types 查看类型错误，修复后重试（工作树已保留）",
			target,
			commit,
		);
	}
	steps.push({
		id: "check-types",
		label: "类型检查自检",
		ok: true,
		durationMs: checkTypesDurationMs,
	});
	reporter.ok("类型检查自检", formatDuration(checkTypesDurationMs));

	const durationMs = Date.now() - startedAt;
	reporter.info("");
	reporter.ok(
		"工作树已就绪",
		`${target}（分支 ${options.branch}，基准 ${options.base}，提交 ${commit}）`,
	);
	reporter.info(`后续可用路径：${target}`);
	reporter.info(`下一步：cd "${target}" && bun run dev`);
	reporter.info("提示：本命令只做引导，不负责清理工作树。");
	reporter.finish({
		ok: true,
		path: target,
		branch: options.branch,
		base: options.base,
		commit,
		steps,
		durationMs,
	});
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	const json = process.argv.includes("--json");
	if (json) {
		writeStdout(
			`${JSON.stringify({ ok: false, phase: "error", error: message })}\n`,
		);
	} else {
		writeStderr(`工作树引导执行失败：${message.split(/\r?\n/)[0]}\n`);
	}
	process.exit(1);
});
