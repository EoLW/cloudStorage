import { spawn } from "node:child_process";

import { writeStderr, writeStdout } from "./stdio";

/**
 * 子进程执行封装：统一处理输出继承/捕获、超时与耗时统计。
 *
 * 不做 shell 拼接，命令与参数始终以数组传递，Windows 与 POSIX 行为一致。
 */

export type OutputMode =
	/** 子进程直接继承终端输出，不捕获。 */
	| "inherit"
	/** 捕获输出但不转发。 */
	| "capture"
	/** 转发到标准输出/标准错误，同时捕获（用于失败后判断原因）。 */
	| "tee"
	/** 全部转发到标准错误（--json 模式保持 stdout 只有 JSON）。 */
	| "tee-stderr";

export interface CommandResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	timedOut: boolean;
}

export interface RunCommandOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	mode?: OutputMode;
	timeoutMs?: number;
	/** 每个输出流保留的最大字符数（只保留末尾），默认 4MB。 */
	captureLimit?: number;
}

const DEFAULT_CAPTURE_LIMIT = 4 * 1024 * 1024;

/** 当前运行时下的 bun 可执行文件；在 bun 进程中直接复用 process.execPath。 */
export function bunExecutable(): string {
	if (/(^|[\\/])bun(\.exe)?$/i.test(process.execPath)) return process.execPath;
	return process.platform === "win32" ? "bun.exe" : "bun";
}

/** 执行一个子进程并等待结束。 */
export function runCommand(
	command: string,
	args: readonly string[],
	options: RunCommandOptions = {},
): Promise<CommandResult> {
	const mode = options.mode ?? "inherit";
	const captures = mode !== "inherit";
	const forwards = mode !== "capture";
	const forwardToStderr = mode === "tee-stderr";
	const captureLimit = options.captureLimit ?? DEFAULT_CAPTURE_LIMIT;

	return new Promise<CommandResult>((resolvePromise, reject) => {
		const startedAt = Date.now();
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const keepTail = (current: string, chunk: Buffer | string): string => {
			const next = current + chunk.toString();
			return next.length > captureLimit
				? next.slice(next.length - captureLimit)
				: next;
		};
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: captures ? ["inherit", "pipe", "pipe"] : "inherit",
			shell: false,
			windowsHide: true,
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout = keepTail(stdout, chunk);
			if (!forwards) return;
			if (forwardToStderr) writeStderr(chunk);
			else writeStdout(chunk);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr = keepTail(stderr, chunk);
			if (forwards) writeStderr(chunk);
		});
		const timeoutMs = options.timeoutMs ?? 0;
		const timer =
			timeoutMs > 0
				? setTimeout(() => {
						timedOut = true;
						child.kill();
					}, timeoutMs)
				: undefined;
		const finish = (code: number | null, signal: NodeJS.Signals | null) => {
			if (timer) clearTimeout(timer);
			resolvePromise({
				code,
				signal,
				stdout,
				stderr,
				durationMs: Date.now() - startedAt,
				timedOut,
			});
		};
		child.once("error", (error) => {
			if (timer) clearTimeout(timer);
			reject(error);
		});
		child.once("close", finish);
	});
}
