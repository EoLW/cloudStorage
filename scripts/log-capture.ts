import { type ChildProcess, spawn } from "node:child_process";
import { dirname } from "node:path";

import {
	createLogFileWriter,
	ensureLogDir,
	type LogFileWriter,
	resolveLogFilePath,
} from "./lib/logs";
import {
	type StdioSink,
	stderrSink,
	stdoutSink,
	writeStderr,
} from "./lib/stdio";

/**
 * 进程日志接缝：运行子命令，把 stdout/stderr 按行写成 `[name] 行` 到固定
 * 日志文件，同时把同样的带前缀文本转发到终端。
 *
 * `scripts/dev.ts` 与 `scripts/run-playwright.ts` 复用本模块；命令行入口为
 *
 * `bun scripts/log-capture.ts --name <前缀> --log <文件名> -- <命令...>`
 *
 * 子命令失败时由调用方打印 {@link formatFailureNotice}，返回结果里携带日志
 * 绝对路径与原始退出码。
 */

const USAGE =
	"用法：bun scripts/log-capture.ts --name <前缀> --log <文件名> -- <命令...>";

/** 参数用法错误：入口以退出码 2 结束。 */
export class LogCaptureUsageError extends Error {
	readonly usage = USAGE;
}

export interface LogCaptureOptions {
	/** 行前缀里的名字，例如 web / server / worker / e2e。 */
	name: string;
	/** 日志文件名（相对日志目录）或绝对路径。 */
	log: string;
	command: string;
	args: readonly string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** 终端输出目标；默认阻塞写入 stdout / stderr，避免退出时丢弃缓冲。 */
	stdout?: StdioSink;
	stderr?: StdioSink;
}

export interface LogCaptureResult {
	/** 子进程退出码；被信号结束时为 null。 */
	code: number | null;
	signal: NodeJS.Signals | null;
	/** 日志文件绝对路径。 */
	logPath: string;
	durationMs: number;
}

export interface StartedLogCapture {
	readonly child: ChildProcess;
	readonly logPath: string;
	readonly result: Promise<LogCaptureResult>;
}

export interface LogCaptureInvocation {
	name: string;
	log: string;
	command: string;
	args: string[];
}

/** 解析 `--name <前缀> --log <文件名> -- <命令...>`。 */
export function parseLogCaptureArgs(
	argv: readonly string[],
): LogCaptureInvocation {
	const separator = argv.indexOf("--");
	if (separator < 0) {
		throw new LogCaptureUsageError("缺少 -- 分隔符，无法区分选项与子命令");
	}
	let name = "";
	let log = "";
	for (let index = 0; index < separator; index += 1) {
		const option = argv[index] ?? "";
		if (option !== "--name" && option !== "--log") {
			throw new LogCaptureUsageError(`未知参数：${option}`);
		}
		const value = argv[index + 1];
		if (value === undefined || value.startsWith("--")) {
			throw new LogCaptureUsageError(`${option} 缺少值`);
		}
		index += 1;
		if (option === "--name") name = value;
		else log = value;
	}
	const command = argv[separator + 1];
	const args = argv.slice(separator + 2);
	if (!name.trim()) throw new LogCaptureUsageError("缺少 --name");
	if (!log.trim()) throw new LogCaptureUsageError("缺少 --log");
	if (!command) throw new LogCaptureUsageError("-- 之后缺少要运行的命令");
	return { name: name.trim(), log: log.trim(), command, args };
}

/** 失败时的终端提示：日志绝对路径放在最后，便于直接复制。 */
export function formatFailureNotice(result: {
	code: number | null;
	signal: NodeJS.Signals | null;
	logPath: string;
}): string {
	const reason =
		result.signal !== null
			? `被信号 ${result.signal} 终止`
			: `退出码 ${result.code ?? "未知"}`;
	return `[log-capture] 子进程失败（${reason}），日志：${result.logPath}`;
}

function startWriters(options: {
	name: string;
	logPath: string;
	stdout: StdioSink;
	stderr: StdioSink;
}): { stdout: LogFileWriter; stderr: LogFileWriter } {
	const stdout = createLogFileWriter({
		name: options.name,
		filePath: options.logPath,
		onLine: (line) => options.stdout.write(`${line}\n`),
	});
	const stderr = createLogFileWriter({
		name: options.name,
		filePath: options.logPath,
		onLine: (line) => options.stderr.write(`${line}\n`),
	});
	return { stdout, stderr };
}

/** 启动被日志捕获的子进程；调用方可用 `child` 做优雅结束。 */
export function startLogCapture(options: LogCaptureOptions): StartedLogCapture {
	const env = options.env ?? process.env;
	const logPath = resolveLogFilePath(options.log, env);
	ensureLogDir(dirname(logPath));
	const writers = startWriters({
		name: options.name,
		logPath,
		stdout: options.stdout ?? stdoutSink,
		stderr: options.stderr ?? stderrSink,
	});
	const startedAt = Date.now();
	const child = spawn(options.command, options.args, {
		cwd: options.cwd,
		env,
		stdio: ["inherit", "pipe", "pipe"],
		shell: false,
		windowsHide: true,
	});
	const result = new Promise<LogCaptureResult>((resolvePromise, reject) => {
		child.stdout?.on("data", (chunk: Buffer) => {
			writers.stdout.write(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			writers.stderr.write(chunk);
		});
		child.once("error", (error) => {
			writers.stdout.flush();
			writers.stderr.flush();
			reject(error);
		});
		child.once("close", (code, signal) => {
			writers.stdout.flush();
			writers.stderr.flush();
			resolvePromise({
				code,
				signal,
				logPath,
				durationMs: Date.now() - startedAt,
			});
		});
	});
	return { child, logPath, result };
}

/** 启动并等待子进程结束。 */
export function runWithLogCapture(
	options: LogCaptureOptions,
): Promise<LogCaptureResult> {
	return startLogCapture(options).result;
}

async function main(): Promise<void> {
	let invocation: LogCaptureInvocation;
	try {
		invocation = parseLogCaptureArgs(process.argv.slice(2));
	} catch (error) {
		if (error instanceof LogCaptureUsageError) {
			writeStderr(`${error.message}\n${USAGE}\n`);
			process.exit(2);
		}
		throw error;
	}
	try {
		const result = await runWithLogCapture({
			...invocation,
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
			`[log-capture] 无法启动子进程（${invocation.command}）：${message}\n`,
		);
		process.exit(1);
	}
}

if (import.meta.main) {
	void main();
}
