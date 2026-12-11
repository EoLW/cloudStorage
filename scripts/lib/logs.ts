import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { resolveTestTempDir } from "../../test-temp";

/**
 * 固定日志目录与按行前缀写入。
 *
 * 约定（与 implementation-contract.md 的「日志」一致）：
 * - 目录由 `CLOUDSTORAGE_LOG_DIR` 覆盖，默认 `<测试临时目录>/cloudstorage-logs`。
 * - 每行写成 `[name] 行`，终端转发与文件内容保持同一个前缀格式。
 * - 多个进程写同一文件时，每行一次 append，不截断、不互相覆盖。
 */

/** 覆盖日志目录的环境变量。 */
export const LOG_DIR_ENV = "CLOUDSTORAGE_LOG_DIR";

/** 测试临时目录下的固定日志目录名。 */
export const DEFAULT_LOG_DIR_NAME = "cloudstorage-logs";

/** 解析日志目录：环境变量优先，否则落在测试临时目录下。 */
export function resolveLogDir(env: NodeJS.ProcessEnv = process.env): string {
	const configured = env[LOG_DIR_ENV]?.trim();
	if (configured) return resolve(configured);
	const tempRoot = resolveTestTempDir() ?? tmpdir();
	return resolve(tempRoot, DEFAULT_LOG_DIR_NAME);
}

/** 解析日志文件绝对路径：`fileName` 可为相对日志目录的文件名或绝对路径。 */
export function resolveLogFilePath(
	fileName: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	if (isAbsolute(fileName)) return resolve(fileName);
	return resolve(resolveLogDir(env), fileName);
}

/** 确保日志目录存在，返回目录绝对路径。 */
export function ensureLogDir(dir: string): string {
	mkdirSync(dir, { recursive: true });
	return dir;
}

/** 一行日志的统一格式。 */
export function formatLogLine(name: string, line: string): string {
	return `[${name}] ${line}`;
}

export interface LineSplitter {
	/** 喂入一个输出块，切分出的完整行交给回调。 */
	push(chunk: string | Buffer): void;
	/** 写出缓冲区里最后一个没有换行结尾的残行。 */
	flush(): void;
}

/**
 * 按 `\n` 切行，保留未完结的残行；用 `StringDecoder` 处理跨块多字节字符。
 */
export function createLineSplitter(
	onLine: (line: string) => void,
): LineSplitter {
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	const emit = (line: string) => {
		onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
	};
	return {
		push(chunk) {
			buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
			let index = buffer.indexOf("\n");
			while (index >= 0) {
				emit(buffer.slice(0, index));
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf("\n");
			}
		},
		flush() {
			buffer += decoder.end();
			if (buffer) {
				emit(buffer);
				buffer = "";
			}
		},
	};
}

export interface LogFileWriter {
	readonly filePath: string;
	/** 行已写入；`onLine` 收到与文件一致（带前缀）的文本。 */
	write(chunk: string | Buffer): void;
	/** 写出残行。 */
	flush(): void;
}

export interface LogFileWriterOptions {
	/** 行前缀里的名字，例如 web / server / e2e。 */
	name: string;
	/** 日志文件绝对路径；调用方负责创建目录。 */
	filePath: string;
	/** 每写完一行回调（已带前缀），用于同时转发终端。 */
	onLine?: (line: string) => void;
}

/**
 * 创建按行前缀写入的日志写入器。
 *
 * 每行单独 `appendFileSync`：写入内容含完整前缀与换行，多个进程/流并发时
 * 内核层按 O_APPEND 追加，不会互相截断；行间顺序由实际写入顺序决定。
 */
export function createLogFileWriter(
	options: LogFileWriterOptions,
): LogFileWriter {
	const { name, filePath, onLine } = options;
	const splitter = createLineSplitter((line) => {
		const formatted = formatLogLine(name, line);
		appendFileSync(filePath, `${formatted}\n`, "utf8");
		onLine?.(formatted);
	});
	return {
		filePath,
		write(chunk) {
			splitter.push(chunk);
		},
		flush() {
			splitter.flush();
		},
	};
}

/** 创建（并确保父目录存在的）日志写入器。 */
export function openLogFileWriter(
	options: LogFileWriterOptions & { env?: NodeJS.ProcessEnv },
): LogFileWriter {
	const filePath = isAbsolute(options.filePath)
		? options.filePath
		: resolveLogFilePath(options.filePath, options.env ?? process.env);
	ensureLogDir(dirname(filePath));
	return createLogFileWriter({ ...options, filePath });
}
