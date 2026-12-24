import { join } from "node:path";
import {
	createReporter,
	formatDuration,
	parseJsonFlag,
	type Reporter,
	usageError,
} from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import {
	bunExecutable,
	type CommandResult,
	type OutputMode,
	runCommand,
} from "./lib/exec";
import { preflight } from "./lib/preflight";
import { writeStderr, writeStdout } from "./lib/stdio";

interface WorkspaceFallback {
	workspaces: readonly string[];
	script: string;
}

interface VerifyStep {
	id: string;
	label: string;
	args: readonly string[];
	/** 本地受限环境下 turbo 无法写入工作树时的等价兜底（正常环境不触发）。 */
	fallback?: WorkspaceFallback;
}

/**
 * 验证步骤数组：按顺序执行。新增检查在这里插入步骤。
 *
 * 顺序约定：工单检查 → 只读 lint → 类型检查 → 单测 → 构建 → Worker 产物验证 → 文档链接。
 */
const STEPS: readonly VerifyStep[] = [
	{
		id: "tracker",
		label: "工单检查",
		args: ["run", "tracker:check"],
	},
	{
		id: "lint",
		label: "只读 lint",
		args: ["run", "lint"],
	},
	{
		id: "check-types",
		label: "类型检查",
		args: ["run", "check-types"],
		fallback: {
			workspaces: [
				"packages/db",
				"packages/storage",
				"packages/auth",
				"packages/api",
				"packages/ui",
				"apps/server",
				"apps/web",
			],
			script: "check-types",
		},
	},
	{
		id: "test",
		label: "单元测试",
		args: ["run", "test"],
	},
	{
		id: "build",
		label: "构建",
		args: ["run", "build"],
		fallback: {
			workspaces: [
				"packages/db",
				"packages/storage",
				"packages/auth",
				"packages/api",
				"apps/server",
				"apps/web",
			],
			script: "build",
		},
	},
	{
		id: "worker-dist",
		label: "Worker 产物验证",
		args: ["run", "test:worker-dist"],
	},
	{
		id: "docs-links",
		label: "文档链接",
		args: ["run", "docs:links"],
	},
];

interface StepResult {
	id: string;
	label: string;
	ok: boolean;
	durationMs: number;
	exitCode: number | null;
	fallback: boolean;
}

/** 识别本地 DSH 沙箱下 turbo 子进程被拒绝写入工作树的特征。 */
function isLocalTurboPermissionFailure(result: CommandResult): boolean {
	const output = `${result.stdout}\n${result.stderr}`;
	const permissionDenied =
		/EPERM: operation not permitted|os error 5|拒绝访问/i.test(output);
	if (!permissionDenied) return false;
	return /turbo|Failed to replay logs|error with cache|error creating log file/i.test(
		output,
	);
}

async function runWorkspaceFallback(
	root: string,
	fallback: WorkspaceFallback,
	mode: OutputMode,
	reporter: Reporter,
): Promise<{ ok: boolean; exitCode: number | null }> {
	for (const workspace of fallback.workspaces) {
		reporter.info(`  -> ${workspace}：bun run ${fallback.script}`);
		const result = await runCommand(bunExecutable(), ["run", fallback.script], {
			cwd: join(root, workspace),
			mode,
		});
		if (result.code !== 0) {
			return { ok: false, exitCode: result.code };
		}
	}
	return { ok: true, exitCode: 0 };
}

const USAGE = "用法：bun run verify [--json]";

/**
 * 受限沙箱下允许 turbo 失败后逐工作区兜底的显式开关。
 *
 * 默认关闭：任何 turbo 失败都如实失败，避免把真实错误吞成「兜底成功」。
 * 只有显式设置 CLOUDSTORAGE_VERIFY_ALLOW_FALLBACK=1 时才在识别到
 * turbo 被拒绝写入工作树（EPERM / os error 5）时执行等价兜底。
 */
const FALLBACK_ENV = "CLOUDSTORAGE_VERIFY_ALLOW_FALLBACK";

async function main(): Promise<void> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	if (args.length > 0) {
		usageError(json, `未知参数：${args[0]}`, USAGE);
	}
	const reporter = createReporter({ json });
	const allowFallback = process.env[FALLBACK_ENV] === "1";
	const root = resolveRootDir();
	const mode: OutputMode = json ? "tee-stderr" : "tee";
	const startedAt = Date.now();

	reporter.info(
		"验证前置要求：PostgreSQL 可用且迁移已应用（bun run db:migrate）；" +
			"本命令不会启动服务，也不会重置数据。",
	);
	reporter.step("轻预检");
	const report = await preflight("light", { root });
	if (!report.ok) {
		reporter.fail(
			"轻预检未通过，验证步骤未执行",
			`${report.problems.length} 个问题需要处理`,
		);
		for (const problem of report.problems) {
			reporter.fail(problem.message, undefined, problem.fix);
		}
		reporter.info("请按上面的修复步骤处理后再运行 bun run verify。");
		reporter.finish({
			ok: false,
			phase: "preflight",
			problems: report.problems,
			durationMs: Date.now() - startedAt,
		});
	}
	reporter.ok("轻预检通过", report.checks.join("；"));

	const results: StepResult[] = [];
	for (const [index, step] of STEPS.entries()) {
		reporter.step(`[${index + 1}/${STEPS.length}] ${step.label}`);
		if (
			step.id === "worker-dist" &&
			!results.find((item) => item.id === "build")?.ok
		) {
			reporter.warn("构建未通过，跳过 Worker 产物验证，避免误用旧产物");
			results.push({
				id: step.id,
				label: step.label,
				ok: false,
				durationMs: 0,
				exitCode: null,
				fallback: false,
			});
			continue;
		}
		const stepStartedAt = Date.now();
		let result = await runCommand(bunExecutable(), step.args, {
			cwd: root,
			mode,
		});
		let usedFallback = false;
		if (
			result.code !== 0 &&
			step.fallback &&
			isLocalTurboPermissionFailure(result)
		) {
			if (allowFallback) {
				usedFallback = true;
				reporter.warn(
					`检测到本地沙箱禁止 turbo 子进程写入工作树，因 ${FALLBACK_ENV}=1 改用逐工作区命令兜底`,
					"检查内容与 CI 中的 turbo 任务等价，仅执行方式不同；默认不启用该开关",
				);
				const fallbackResult = await runWorkspaceFallback(
					root,
					step.fallback,
					mode,
					reporter,
				);
				result = { ...result, code: fallbackResult.exitCode };
			} else {
				reporter.warn(
					"检测到 turbo 子进程无法写入工作树（受限沙箱）",
					`默认严格执行：任何失败都如实失败。如确认是沙箱限制，设置 ${FALLBACK_ENV}=1 后重试可改用逐工作区等价兜底`,
				);
			}
		}
		const durationMs = Date.now() - stepStartedAt;
		const ok = result.code === 0;
		results.push({
			id: step.id,
			label: step.label,
			ok,
			durationMs,
			exitCode: result.code,
			fallback: usedFallback,
		});
		reporter.info(
			ok
				? `    OK（${formatDuration(durationMs)}${usedFallback ? "，兜底" : ""}）`
				: `    FAIL（${formatDuration(durationMs)}，退出码 ${result.code ?? "未知"}）`,
		);
	}

	const passed = results.filter((result) => result.ok).length;
	const totalDuration = Date.now() - startedAt;
	const ok = passed === results.length;
	reporter.info("");
	reporter.info(
		`验证摘要：通过 ${passed}/${results.length} 步，总耗时 ${formatDuration(totalDuration)}`,
	);
	for (const result of results) {
		reporter.info(
			`${result.ok ? "✓" : "✗"} ${result.label}（${formatDuration(result.durationMs)}）${
				result.fallback ? "（本地沙箱兜底）" : ""
			}`,
		);
	}
	reporter.finish({
		ok,
		phase: "steps",
		steps: results,
		durationMs: totalDuration,
	});
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	const json = process.argv.includes("--json");
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`验证执行失败：${message.split(/\r?\n/)[0]}\n`);
	}
	process.exit(1);
});
