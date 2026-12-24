import { writeSync } from "node:fs";

/**
 * 根脚本共用的同步标准流写入。
 *
 * Node/Bun 在 `process.exit()` 时不会等待 stdout/stderr 的异步缓冲；
 * 在 Linux 管道下，超过管道容量的输出会被截断。根脚本统一用阻塞写入，
 * 保证进程退出前所有字节已写入内核，Windows 与 POSIX 行为一致。
 */

const RETRY_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function writeAll(fd: 1 | 2, data: string | Uint8Array): void {
	const buffer =
		typeof data === "string"
			? Buffer.from(data, "utf8")
			: Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	let offset = 0;
	while (offset < buffer.length) {
		try {
			const written = writeSync(fd, buffer, offset, buffer.length - offset);
			if (written <= 0) {
				throw new Error(`标准流写入未取得进展（fd=${fd}）`);
			}
			offset += written;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EAGAIN" || code === "EWOULDBLOCK") {
				Atomics.wait(RETRY_SLEEP, 0, 0, 1);
				continue;
			}
			throw error;
		}
	}
}

/** 同步写满 stdout。 */
export function writeStdout(data: string | Uint8Array): void {
	writeAll(1, data);
}

/** 同步写满 stderr。 */
export function writeStderr(data: string | Uint8Array): void {
	writeAll(2, data);
}

/** 只要求 `write` 的文本输出目标，供日志转发等接缝注入。 */
export interface StdioSink {
	write(data: string | Uint8Array): void;
}

export const stdoutSink: StdioSink = { write: writeStdout };
export const stderrSink: StdioSink = { write: writeStderr };
