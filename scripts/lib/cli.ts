/**
 * 根脚本共用的命令行输出与退出码约定。
 *
 * - 退出码：0 成功、1 检查失败、2 参数用法错误。
 * - `--json` 模式下 stdout 只输出一行 JSON，人工可读信息改走 stderr，
 *   保证机器可读输出不被进度日志污染。
 * - 标准流统一走同步写入，避免 `process.exit()` 丢弃尚未刷新的管道缓冲。
 */

import { writeStderr, writeStdout } from "./stdio";

export const EXIT_OK = 0;
export const EXIT_FAILURE = 1;
export const EXIT_USAGE = 2;

export interface ParsedCliArgs {
	/** 是否要求机器可读 JSON 输出。 */
	json: boolean;
	/** 移除 --json 之后的其余参数。 */
	args: string[];
}

/** 从参数列表中剥离 --json（可重复出现），其余参数保持原顺序。 */
export function parseJsonFlag(argv: readonly string[]): ParsedCliArgs {
	const args: string[] = [];
	let json = false;
	for (const arg of argv) {
		if (arg === "--json") {
			json = true;
			continue;
		}
		args.push(arg);
	}
	return { json, args };
}

/**
 * 参数用法错误：退出码 2。
 *
 * JSON 模式向 stdout 输出单行 `{ ok: false, error }`，人工可读信息写 stderr，
 * 保证 `--json` 时 stdout 只有一行 JSON。
 */
export function usageError(
	json: boolean,
	message: string,
	usage?: string,
): never {
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`${message}\n`);
		if (usage) writeStderr(`${usage}\n`);
	}
	process.exit(EXIT_USAGE);
}

/** 把毫秒数格式化为人类可读的耗时。 */
export function formatDuration(milliseconds: number): string {
	if (milliseconds < 1000) return `${milliseconds}ms`;
	return `${(milliseconds / 1000).toFixed(1)}s`;
}

export interface ReporterOptions {
	json?: boolean;
}

export interface Reporter {
	readonly json: boolean;
	/** 是否出现过失败项。 */
	readonly failed: boolean;
	/** 打印一个阶段标题。 */
	step(label: string): void;
	/** 打印普通信息行。 */
	info(message: string): void;
	/** 打印通过项。 */
	ok(label: string, detail?: string): void;
	/** 打印警告项（不改变失败状态）。 */
	warn(label: string, detail?: string, fix?: string): void;
	/** 打印失败项并标记失败。 */
	fail(label: string, detail?: string, fix?: string): void;
	/** 输出最终结果并结束进程：JSON 模式 stdout 只输出一行 JSON。 */
	finish(payload: { ok: boolean } & Record<string, unknown>): never;
}

/**
 * 创建统一风格的控制台输出器。
 *
 * 人工可读输出在 JSON 模式下写入 stderr，确保 `--json` 时 stdout 只有一行 JSON。
 */
export function createReporter(options: ReporterOptions = {}): Reporter {
	const json = Boolean(options.json);
	let failed = false;
	const line = (message: string) => {
		if (json) {
			writeStderr(`${message}\n`);
		} else {
			writeStdout(`${message}\n`);
		}
	};
	return {
		json,
		get failed() {
			return failed;
		},
		step(label) {
			line(`==> ${label}`);
		},
		info(message) {
			line(message);
		},
		ok(label, detail) {
			line(`✓ ${label}${detail ? `：${detail}` : ""}`);
		},
		warn(label, detail, fix) {
			line(`! ${label}${detail ? `：${detail}` : ""}`);
			if (fix) line(`  修复：${fix}`);
		},
		fail(label, detail, fix) {
			failed = true;
			line(`✗ ${label}${detail ? `：${detail}` : ""}`);
			if (fix) line(`  修复：${fix}`);
		},
		finish(payload) {
			if (json) {
				writeStdout(`${JSON.stringify(payload)}\n`);
			}
			process.exit(payload.ok ? EXIT_OK : EXIT_FAILURE);
		},
	};
}
