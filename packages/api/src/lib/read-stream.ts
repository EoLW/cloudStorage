import type { Readable } from "node:stream";

// 只保留上限内的字节。提前结束或读取失败时由这里释放底层对象流。
export async function readStreamWithByteLimit(
	stream: Readable,
	maxBytes: number,
): Promise<{ exceeded: true } | { exceeded: false; buffer: Buffer }> {
	const chunks: Buffer[] = [];
	let totalBytes = 0;

	try {
		for await (const raw of stream) {
			const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
			totalBytes += buf.length;
			if (totalBytes > maxBytes) {
				stream.destroy();
				return { exceeded: true };
			}
			chunks.push(buf);
		}
		return { exceeded: false, buffer: Buffer.concat(chunks, totalBytes) };
	} catch (error) {
		stream.destroy();
		throw error;
	}
}
