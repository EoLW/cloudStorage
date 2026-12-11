import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
	bunExecutable,
	cleanEnv,
	REPO_ROOT,
	runTool,
	useTempDir,
} from "./harness";

/**
 * 日志落盘接缝测试：只启动进程，不 import scripts/**。
 *
 * 覆盖 log-capture 的行前缀、终端转发、失败时打印日志路径、退出码透传、
 * 跨进程并发追加与 CLOUDSTORAGE_LOG_DIR 覆盖；以及开发启动器与 E2E 启动器。
 */

const CAPTURE = "scripts/log-capture.ts";

/** 隔离日志目录到临时 fixture，同时保留运行 bun 所需的系统变量。 */
function logDirEnv(logDir: string): NodeJS.ProcessEnv {
	return cleanEnv({ CLOUDSTORAGE_LOG_DIR: logDir });
}

interface AsyncToolRun {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** 异步启动仓库工具，用于验证多个进程同时写同一日志文件。 */
function runToolAsync(
	script: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
): Promise<AsyncToolRun> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(
			bunExecutable(),
			[resolve(REPO_ROOT, script), ...args],
			{
				cwd: REPO_ROOT,
				env,
				shell: false,
				windowsHide: true,
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.once("error", reject);
		child.once("close", (status) => {
			resolvePromise({ status, stdout, stderr });
		});
	});
}

/** 构造 log-capture 的参数：--name <前缀> --log <文件名> -- <命令...>。 */
function captureArgs(
	name: string,
	log: string,
	stub: readonly string[],
): string[] {
	return ["--name", name, "--log", log, "--", ...stub];
}

/** 短命 stub 子进程：用 bun -e 执行一段脚本。 */
function stubCode(code: string): string[] {
	return [bunExecutable(), "-e", code];
}

function linesOf(text: string): string[] {
	return text.split(/\r?\n/).filter((line) => line.length > 0);
}

function lastLine(text: string): string {
	return linesOf(text).at(-1) ?? "";
}

describe("日志落盘（log-capture）", () => {
	const temp = useTempDir("cloudstorage-logs-");

	it("按行写 [name] 前缀，并把同样带前缀的 stdout 转发到终端", () => {
		const logFile = "sample.log";
		const run = runTool(
			CAPTURE,
			captureArgs(
				"stub",
				logFile,
				stubCode('process.stdout.write("alpha\\nbeta\\n");'),
			),
			{ env: logDirEnv(temp.path), timeoutMs: 30_000 },
		);
		expect(run.status).toBe(0);
		const fileLines = linesOf(readFileSync(join(temp.path, logFile), "utf8"));
		expect(fileLines).toEqual(["[stub] alpha", "[stub] beta"]);
		expect(linesOf(run.stdout)).toEqual(["[stub] alpha", "[stub] beta"]);
		expect(run.stderr).toBe("");
	});

	it("失败时终端末尾打印日志绝对路径，并透传退出码", () => {
		const logFile = "failure.log";
		const run = runTool(
			CAPTURE,
			captureArgs(
				"fail",
				logFile,
				stubCode(
					'process.stdout.write("out\\n"); process.stderr.write("boom\\n"); process.exit(3);',
				),
			),
			{ env: logDirEnv(temp.path), timeoutMs: 30_000 },
		);
		expect(run.status).toBe(3);
		const logPath = join(temp.path, logFile);
		expect(existsSync(logPath)).toBe(true);
		const fileLines = linesOf(readFileSync(logPath, "utf8"));
		expect(fileLines).toContain("[fail] out");
		expect(fileLines).toContain("[fail] boom");
		expect(run.stdout).toContain("[fail] out");
		expect(run.stderr).toContain("[fail] boom");
		expect(lastLine(run.stderr)).toContain(logPath);
	});

	it("CLOUDSTORAGE_LOG_DIR 覆盖默认日志目录", () => {
		const logFile = "override.log";
		const nestedDir = join(temp.path, "nested", "logs");
		const run = runTool(
			CAPTURE,
			captureArgs("override", logFile, stubCode('console.log("hello");')),
			{ env: logDirEnv(nestedDir), timeoutMs: 30_000 },
		);
		expect(run.status).toBe(0);
		expect(linesOf(readFileSync(join(nestedDir, logFile), "utf8"))).toEqual([
			"[override] hello",
		]);
	});

	it("两个进程并发写同一日志文件时按行完整追加，不互相截断", async () => {
		const logFile = "concurrent.log";
		const writer = (prefix: string): string[] =>
			stubCode(
				`for (let index = 0; index < 40; index += 1) { console.log("${prefix}-" + String(index).padStart(2, "0")); }`,
			);
		const env = logDirEnv(temp.path);
		const [first, second] = await Promise.all([
			runToolAsync(CAPTURE, captureArgs("p1", logFile, writer("p1")), env),
			runToolAsync(CAPTURE, captureArgs("p2", logFile, writer("p2")), env),
		]);
		expect(first.status).toBe(0);
		expect(second.status).toBe(0);
		const fileLines = linesOf(readFileSync(join(temp.path, logFile), "utf8"));
		expect(fileLines).toHaveLength(80);
		for (const line of fileLines) {
			const match = /^\[(p1|p2)\] ((?:p1|p2)-\d{2})$/.exec(line);
			expect(match, `残行或跨进程交错：${line}`).toBeTruthy();
			expect(match?.[1]).toBe(match?.[2]?.slice(0, 2));
		}
		for (const prefix of ["p1", "p2"] as const) {
			for (let index = 0; index < 40; index += 1) {
				const payload = `${prefix}-${String(index).padStart(2, "0")}`;
				expect(fileLines).toContain(`[${prefix}] ${payload}`);
			}
		}
	});
});

describe("开发启动器（dev --dry-run）", () => {
	const temp = useTempDir("cloudstorage-dev-");

	it("打印三个服务将启动的真实脚本与日志路径，且不启动进程或创建日志", () => {
		const run = runTool("scripts/dev.ts", ["--dry-run"], {
			env: logDirEnv(temp.path),
			timeoutMs: 30_000,
		});
		expect(run.status).toBe(0);
		expect(run.stdout).toContain(`日志目录：${temp.path}`);
		for (const [name, logFile] of [
			["web", "dev-web.log"],
			["server", "dev-server.log"],
			["worker", "dev-worker.log"],
		] as const) {
			expect(run.stdout).toContain(`[${name}]`);
			expect(run.stdout).toContain(join(temp.path, logFile));
			expect(existsSync(join(temp.path, logFile))).toBe(false);
		}
		expect(run.stdout).toContain("bun run dev:worker");
		expect(run.stdout).toContain("node scripts/run-next.mjs dev");
		expect(run.stdout).toContain("tsx watch src/index.ts");
		expect(run.stdout).toContain("tsx watch src/worker.ts");
	});
});

describe("E2E 启动器（run-playwright）", () => {
	const temp = useTempDir("cloudstorage-e2e-");

	it("把 Playwright 输出按 [e2e] 前缀写入 e2e.log 并转发终端", () => {
		const run = runTool("scripts/run-playwright.ts", ["test", "--list"], {
			env: logDirEnv(temp.path),
			timeoutMs: 120_000,
		});
		expect(run.status).toBe(0);
		const logPath = join(temp.path, "e2e.log");
		expect(existsSync(logPath)).toBe(true);
		const fileLines = linesOf(readFileSync(logPath, "utf8"));
		expect(fileLines.length).toBeGreaterThan(0);
		for (const line of fileLines) {
			expect(line.startsWith("[e2e] ")).toBe(true);
		}
		const terminalLines = linesOf(run.stdout);
		expect(terminalLines.length).toBeGreaterThan(0);
		for (const line of terminalLines) {
			expect(line.startsWith("[e2e] ")).toBe(true);
		}
	});
});
