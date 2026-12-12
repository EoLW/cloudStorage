import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { bunExecutable } from "./lib/exec";
import { resolveLogDir, resolveLogFilePath } from "./lib/logs";
import { startLogCapture } from "./log-capture";

/**
 * 带日志落盘与行首前缀的开发启动器。
 *
 * 分别启动 Web、API 与 BullMQ Worker 三个真实开发脚本（读取各 workspace
 * `package.json` 的脚本，不经过 turbo TUI），每个进程的输出同时：
 * - 以 `[web] ` / `[server] ` / `[worker] ` 前缀写入固定日志文件；
 * - 转发到当前终端。
 *
 * Ctrl+C 时向全部子进程发送中断并等待退出；`--dry-run` 只打印将启动的
 * 命令与日志路径，不启动任何进程。
 */

const REPO_ROOT = resolve(import.meta.dirname, "..");

interface ServiceSpec {
	name: string;
	workspace: string;
	script: string;
	log: string;
}

const SERVICES: readonly ServiceSpec[] = [
	{ name: "web", workspace: "apps/web", script: "dev", log: "dev-web.log" },
	{
		name: "server",
		workspace: "apps/server",
		script: "dev",
		log: "dev-server.log",
	},
	{
		name: "worker",
		workspace: "apps/server",
		script: "dev:worker",
		log: "dev-worker.log",
	},
];

const USAGE = [
	"用法：bun scripts/dev.ts [--dry-run]",
	"",
	"  --dry-run   只打印将启动的命令与日志路径，不启动进程",
	"  --help      显示本帮助",
].join("\n");

/** 从 workspace 的真实 package.json 读取开发脚本（找不到时直接报错）。 */
function readWorkspaceScript(spec: ServiceSpec): string {
	const packagePath = join(REPO_ROOT, spec.workspace, "package.json");
	let scripts: Record<string, unknown>;
	try {
		const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as {
			scripts?: Record<string, unknown>;
		};
		scripts = parsed.scripts ?? {};
	} catch (error) {
		throw new Error(
			`无法读取 ${spec.workspace}/package.json：${(error as Error).message}`,
		);
	}
	const script = scripts[spec.script];
	if (typeof script !== "string" || !script.trim()) {
		throw new Error(`${spec.workspace}/package.json 缺少 ${spec.script} 脚本`);
	}
	return script.trim();
}

interface RunSummary {
	code: number;
}

function printHeader(logDir: string, extra?: string): void {
	process.stdout.write(`日志目录：${logDir}\n`);
	if (extra) process.stdout.write(`${extra}\n`);
}

function printServiceLine(
	spec: ServiceSpec,
	script: string,
	logPath: string,
): void {
	process.stdout.write(
		`[${spec.name}] bun run ${spec.script}（工作区 ${spec.workspace}）→ ${logPath}\n`,
	);
	process.stdout.write(`        实际脚本：${script}\n`);
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(`${USAGE}\n`);
		process.exit(0);
	}
	const dryRun = args.includes("--dry-run");
	const unknown = args.filter((arg) => arg !== "--dry-run");
	if (unknown.length > 0) {
		process.stderr.write(`未知参数：${unknown.join(" ")}\n${USAGE}\n`);
		process.exit(2);
	}

	const logDir = resolveLogDir(process.env);
	const scripts = new Map(
		SERVICES.map((spec) => [spec.name, readWorkspaceScript(spec)]),
	);

	if (dryRun) {
		printHeader(
			logDir,
			"（--dry-run：不启动进程，仅打印将启动的命令与日志路径）",
		);
		for (const spec of SERVICES) {
			printServiceLine(
				spec,
				scripts.get(spec.name) ?? "",
				resolveLogFilePath(spec.log, process.env),
			);
		}
		process.exit(0);
	}

	printHeader(logDir, "按 Ctrl+C 结束全部开发进程。");
	const runs = SERVICES.map((spec) => {
		printServiceLine(
			spec,
			scripts.get(spec.name) ?? "",
			resolveLogFilePath(spec.log, process.env),
		);
		const capture = startLogCapture({
			name: spec.name,
			log: spec.log,
			command: bunExecutable(),
			args: ["run", spec.script],
			cwd: join(REPO_ROOT, spec.workspace),
			env: process.env,
		});
		return { spec, capture };
	});

	let shuttingDown = false;
	let shutdownCode = 130;
	const shutdown = (code: number): void => {
		if (shuttingDown) return;
		shuttingDown = true;
		shutdownCode = code;
		for (const run of runs) {
			try {
				if (run.capture.child.exitCode === null) {
					run.capture.child.kill("SIGINT");
				}
			} catch {
				// 子进程可能已经退出
			}
		}
	};
	process.once("SIGINT", () => {
		shutdown(130);
	});
	process.once("SIGTERM", () => {
		shutdown(143);
	});

	const summaries: RunSummary[] = await Promise.all(
		runs.map(async ({ spec, capture }) => {
			try {
				const result = await capture.result;
				if (!shuttingDown) {
					const stream = result.code === 0 ? process.stdout : process.stderr;
					stream.write(
						`[${spec.name}] 进程退出（退出码 ${result.code ?? "未知"}），日志：${result.logPath}\n`,
					);
				}
				return { code: result.code ?? 1 };
			} catch (error) {
				if (!shuttingDown) {
					process.stderr.write(
						`[${spec.name}] 无法启动（${(error as Error).message}），日志：${capture.logPath}\n`,
					);
				}
				return { code: 1 };
			}
		}),
	);

	if (shuttingDown) {
		process.exit(shutdownCode);
	}
	const failed = summaries.find((summary) => summary.code !== 0);
	process.exit(failed ? failed.code : 0);
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	process.stderr.write(`开发启动器失败：${message}\n`);
	process.exit(1);
});
