import { createReporter, EXIT_USAGE, parseJsonFlag } from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import { type PreflightMode, preflight } from "./lib/preflight";
import { writeStderr, writeStdout } from "./lib/stdio";

const USAGE = "用法：bun scripts/preflight.ts --mode <light|heavy> [--json]";

function failUsage(json: boolean, message: string): never {
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`${message}\n${USAGE}\n`);
	}
	process.exit(EXIT_USAGE);
}

function parseMode(json: boolean, args: readonly string[]): PreflightMode {
	let mode: PreflightMode = "light";
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		let value: string | undefined;
		if (arg === "--mode") {
			value = args[index + 1];
			index += 1;
		} else if (arg.startsWith("--mode=")) {
			value = arg.slice("--mode=".length);
		} else {
			failUsage(json, `未知参数：${arg}`);
		}
		if (value !== "light" && value !== "heavy") {
			failUsage(json, `--mode 只接受 light 或 heavy，收到：${value ?? "空"}`);
		}
		mode = value;
	}
	return mode;
}

async function main(): Promise<void> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	const reporter = createReporter({ json });
	const mode = parseMode(json, args);
	const root = resolveRootDir();
	const report = await preflight(mode, { root });
	const label = mode === "heavy" ? "重预检" : "轻预检";
	if (report.ok) {
		reporter.ok(`${label}通过`, report.checks.join("；"));
	} else {
		reporter.fail(`${label}未通过`, `${report.problems.length} 个问题需要处理`);
		for (const problem of report.problems) {
			reporter.fail(problem.message, undefined, problem.fix);
		}
	}
	reporter.finish({
		ok: report.ok,
		mode,
		problems: report.problems,
		checks: report.checks,
	});
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	const json = process.argv.includes("--json");
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`预检执行失败：${message.split(/\r?\n/)[0]}\n`);
	}
	process.exit(1);
});
