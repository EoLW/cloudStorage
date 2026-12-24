import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import {
	createReporter,
	EXIT_USAGE,
	formatDuration,
	parseJsonFlag,
} from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import { bunExecutable, runCommand } from "./lib/exec";
import { preflight } from "./lib/preflight";
import { writeStderr, writeStdout } from "./lib/stdio";

const USAGE =
	"用法：bun run verify:e2e -- <段落ID...> | --all [-- <Playwright 参数...>]\n" +
	"示例：bun run verify:e2e -- 03-upload 04-share -- --grep 上传";

interface ParsedArgs {
	segments: string[];
	all: boolean;
	passthrough: string[];
}

function usageError(json: boolean, message: string): never {
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`${message}\n${USAGE}\n`);
	}
	process.exit(EXIT_USAGE);
}

function parseArgs(json: boolean, argv: readonly string[]): ParsedArgs {
	const separator = argv.indexOf("--");
	const own = separator >= 0 ? argv.slice(0, separator) : argv;
	const passthrough = separator >= 0 ? argv.slice(separator + 1) : [];
	const segments: string[] = [];
	let all = false;
	for (const arg of own) {
		if (arg === "--all") {
			all = true;
			continue;
		}
		if (arg.startsWith("-")) {
			usageError(json, `未知参数：${arg}`);
		}
		segments.push(arg);
	}
	if (all && segments.length > 0) {
		usageError(json, "--all 不能与段落 ID 同时使用");
	}
	if (!all && segments.length === 0) {
		usageError(json, "请指定 E2E 段落 ID，或使用 --all 运行全部段落");
	}
	return { segments, all, passthrough };
}

function listAvailableSegments(root: string): string[] {
	const directory = resolve(root, "tests/e2e");
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.filter((name) => name.endsWith(".spec.ts"))
		.map((name) => name.slice(0, -".spec.ts".length))
		.sort();
}

function resolveSpecs(
	json: boolean,
	root: string,
	segments: readonly string[],
): string[] {
	const available = listAvailableSegments(root);
	const specs: string[] = [];
	for (const segment of segments) {
		if (!/^[A-Za-z0-9-]+$/.test(segment)) {
			usageError(json, `非法的段落 ID：${segment}`);
		}
		const specPath = resolve(root, "tests/e2e", `${segment}.spec.ts`);
		if (!existsSync(specPath)) {
			usageError(
				json,
				`未知段落：${segment}；可用段落：${available.join("、")}`,
			);
		}
		specs.push(`tests/e2e/${segment}.spec.ts`);
	}
	return specs;
}

async function main(): Promise<void> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	const reporter = createReporter({ json });
	const parsed = parseArgs(json, args);
	const root = resolveRootDir();
	const specs = parsed.all ? [] : resolveSpecs(json, root, parsed.segments);
	const startedAt = Date.now();

	reporter.info(
		"E2E 前置要求：PostgreSQL、Redis 可用，Web（:3001）/ API（:3000）/ Worker 已启动；" +
			"E2E 会重置测试数据库中的文件空间与创始人密码，禁止对生产数据库运行。",
	);
	reporter.step("重预检");
	const report = await preflight("heavy", { root });
	if (!report.ok) {
		reporter.fail(
			"重预检未通过，E2E 未执行",
			`${report.problems.length} 个问题需要处理`,
		);
		for (const problem of report.problems) {
			reporter.fail(problem.message, undefined, problem.fix);
		}
		reporter.info(
			"请先按上面的修复步骤启动测试栈（bun run dev 与 bun run dev:worker），再运行 bun run verify:e2e。",
		);
		reporter.finish({
			ok: false,
			phase: "preflight",
			problems: report.problems,
			durationMs: Date.now() - startedAt,
		});
	}
	reporter.ok("重预检通过", report.checks.join("；"));

	const playwrightArgs = ["test", ...specs, ...parsed.passthrough];
	const segments = parsed.all ? ["全部"] : parsed.segments;
	reporter.step(
		`运行 E2E 段落：${parsed.all ? "全部" : parsed.segments.join("、")}`,
	);
	const result = await runCommand(
		bunExecutable(),
		["scripts/run-playwright.ts", ...playwrightArgs],
		{
			cwd: root,
			mode: json ? "tee-stderr" : "tee",
		},
	);
	const durationMs = Date.now() - startedAt;
	const ok = result.code === 0;
	if (ok) {
		reporter.ok(
			`E2E 通过（${segments.join("、")}）`,
			formatDuration(durationMs),
		);
	} else {
		reporter.fail(
			`E2E 失败（${segments.join("、")}）`,
			`退出码 ${result.code ?? "未知"}，用时 ${formatDuration(durationMs)}`,
		);
	}
	reporter.finish({
		ok,
		phase: "e2e",
		segments,
		all: parsed.all,
		exitCode: result.code,
		durationMs,
	});
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	const json = process.argv.includes("--json");
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`E2E 执行失败：${message.split(/\r?\n/)[0]}\n`);
	}
	process.exit(1);
});
