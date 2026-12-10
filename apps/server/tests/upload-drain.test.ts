import { describe, expect, it } from "vitest";

import { drainRequestBody } from "../src/data-plane";

describe("drainRequestBody", () => {
	it("上限内的合法分片完整读完，不取消读取", async () => {
		// 浏览器一次 4MB 分片是常见路径；错误响应前必须把它读完，代理才不会重置连接。
		const chunk = new Uint8Array(1024 * 1024);
		let remaining = 4;
		let cancelled = false;
		let chunkCount = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (remaining === 0) {
					controller.close();
					return;
				}
				remaining -= 1;
				chunkCount += 1;
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});

		await drainRequestBody(body);

		expect(cancelled).toBe(false);
		expect(chunkCount).toBe(4);
	});

	it("达到上限后取消读取，不会无界消费请求体", async () => {
		const limit = 4 * 1024;
		const chunk = new Uint8Array(1024);
		let produced = 0;
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				// 未加上限的实现会一路读到这里；有界实现应在此之前取消。
				if (produced >= 1024 * 1024) {
					throw new Error("请求体被过度读取");
				}
				produced += chunk.byteLength;
				controller.enqueue(chunk);
			},
			cancel() {
				cancelled = true;
			},
		});

		await drainRequestBody(body, limit);

		expect(cancelled).toBe(true);
		expect(produced).toBeLessThanOrEqual(limit);
	});

	it("没有请求体、已读完或已出错的请求体都不抛错", async () => {
		await expect(drainRequestBody(null)).resolves.toBeUndefined();

		const closed = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.close();
			},
		});
		await expect(drainRequestBody(closed)).resolves.toBeUndefined();

		const errored = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.error(new Error("客户端已断开"));
			},
		});
		await expect(drainRequestBody(errored)).resolves.toBeUndefined();
	});
});
