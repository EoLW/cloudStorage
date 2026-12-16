import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { StorageService } from "@cloudstorage/api/context";
import {
	createObjectModule,
	isObjectError,
	OBJECT_ERROR_CODES,
	ObjectError,
} from "@cloudstorage/api/objects";
import type { Database, StorageConnectionRow } from "@cloudstorage/db";
import type { StorageAdapter } from "@cloudstorage/storage";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const CONNECTION = { id: "conn_property_test" } as StorageConnectionRow;
const CONNECTION_ID = "conn_property_test";

type Outcome<T> =
	| { status: "resolved"; value: T }
	| { status: "rejected"; error: unknown };

function createConnectionDb(
	connection: StorageConnectionRow = CONNECTION,
): Database {
	return {
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => [connection],
				}),
			}),
		}),
	} as unknown as Database;
}

function createFailingDb(error: unknown): Database {
	return {
		select() {
			throw error;
		},
	} as unknown as Database;
}

function createStorage(
	factory: (connection: StorageConnectionRow) => StorageAdapter,
): StorageService {
	return {
		rootDir: "",
		adapterFor: factory,
	} as unknown as StorageService;
}

function adapterWith(partial: Partial<StorageAdapter>): StorageAdapter {
	return partial as StorageAdapter;
}

function sha256(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

function toBuffers(chunks: readonly Uint8Array[]): Buffer[] {
	return chunks.map((chunk) => Buffer.from(chunk));
}

function incrementalErrorStream(
	chunks: readonly Buffer[],
	error: Error,
	failAfter = chunks.length,
): Readable {
	let index = 0;
	return new Readable({
		read() {
			if (index < failAfter) {
				this.push(chunks[index]);
				index += 1;
				return;
			}
			this.destroy(error);
		},
	});
}

async function outcome<T>(promise: Promise<T>): Promise<Outcome<T>> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race<Outcome<T>>([
			promise.then(
				(value) => ({ status: "resolved", value }),
				(error) => ({ status: "rejected", error }),
			),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("操作挂起（未在 1500ms 内结束）")),
					1500,
				);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

const chunksArbitrary = fc.array(fc.uint8Array({ maxLength: 64 }), {
	maxLength: 6,
});
const failingChunksArbitrary = fc
	.tuple(chunksArbitrary, fc.nat())
	.map(([chunks, rawFailAfter]) => ({
		chunks,
		failAfter: rawFailAfter % (chunks.length + 1),
	}));
const messageArbitrary = fc.string({ maxLength: 80 });
const errorArbitrary = fc.oneof(
	messageArbitrary.map((message) => ({
		kind: "generic" as const,
		message,
		error: new Error(message),
	})),
	fc
		.record({
			code: fc.constantFrom(...OBJECT_ERROR_CODES),
			message: messageArbitrary,
		})
		.map(({ code, message }) => ({
			kind: "object" as const,
			message,
			code,
			error: new ObjectError(code, message),
		})),
);

describe("对象流属性", () => {
	it("hashStream 对任意分块给出相同 SHA-256，与整段内容一致", async () => {
		await fc.assert(
			fc.asyncProperty(chunksArbitrary, async (generated) => {
				const buffers = toBuffers(generated);
				const expected = Buffer.concat(buffers);
				const module = createObjectModule({
					db: createConnectionDb(),
					storage: createStorage(() => adapterWith({})),
				});
				const digest = await module.hashStream(Readable.from(buffers));
				expect(digest).toBe(sha256(expected));
			}),
			{ numRuns: 100 },
		);
	});

	it("hashStream 遇到任意流错误都包装为 object_read_failed，已包装错误保持原样", async () => {
		await fc.assert(
			fc.asyncProperty(
				failingChunksArbitrary,
				errorArbitrary,
				async (generated, errorCase) => {
					const buffers = toBuffers(generated.chunks);
					const module = createObjectModule({
						db: createConnectionDb(),
						storage: createStorage(() => adapterWith({})),
					});
					const result = await outcome(
						module.hashStream(
							incrementalErrorStream(
								buffers,
								errorCase.error,
								generated.failAfter,
							),
						),
					);
					expect(result.status).toBe("rejected");
					if (result.status !== "rejected") return;
					if (errorCase.kind === "object") {
						expect(result.error).toBe(errorCase.error);
						expect(isObjectError(result.error)).toBe(true);
						return;
					}
					expect(isObjectError(result.error)).toBe(true);
					const objectError = result.error as ObjectError;
					expect(objectError.code).toBe("object_read_failed");
					expect(objectError.message).toContain(errorCase.message);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("writeObject 在任意分块与任意位置源流报错时结束并包装为 object_write_failed", async () => {
		await fc.assert(
			fc.asyncProperty(
				failingChunksArbitrary,
				messageArbitrary,
				async (generated, message) => {
					const buffers = toBuffers(generated.chunks);
					const sourceError = new Error(message);
					const adapter = adapterWith({
						async putObject(_key, body) {
							if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
								return {};
							}
							for await (const _chunk of body) {
								// 消费计量流，触发源流错误转发。
							}
							return {};
						},
					});
					const module = createObjectModule({
						db: createConnectionDb(),
						storage: createStorage(() => adapter),
					});
					const result = await outcome(
						module.writeObject({
							connectionId: CONNECTION_ID,
							objectKey: "property/error.bin",
							body: incrementalErrorStream(
								buffers,
								sourceError,
								generated.failAfter,
							),
						}),
					);
					expect(result.status).toBe("rejected");
					if (result.status !== "rejected") return;
					expect(isObjectError(result.error)).toBe(true);
					const objectError = result.error as ObjectError;
					expect(objectError.code).toBe("object_write_failed");
					expect(objectError.message).toContain(message);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("writeObject 对任意分块返回相同大小与 SHA-256", async () => {
		await fc.assert(
			fc.asyncProperty(chunksArbitrary, async (generated) => {
				const buffers = toBuffers(generated);
				const expected = Buffer.concat(buffers);
				const received: Buffer[] = [];
				const adapter = adapterWith({
					async putObject(_key, body) {
						if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
							received.push(Buffer.from(body));
							return {};
						}
						for await (const chunk of body) {
							received.push(Buffer.from(chunk as Uint8Array));
						}
						return {};
					},
				});
				const module = createObjectModule({
					db: createConnectionDb(),
					storage: createStorage(() => adapter),
				});
				const result = await module.writeObject({
					connectionId: CONNECTION_ID,
					objectKey: "property/success.bin",
					body: Readable.from(buffers),
				});
				expect(result).toEqual({
					size: expected.length,
					checksum: sha256(expected),
				});
				expect(Buffer.concat(received)).toEqual(expected);
			}),
			{ numRuns: 100 },
		);
	});

	it("读取/写入接口对任意适配器错误包装为对应 ObjectError", async () => {
		await fc.assert(
			fc.asyncProperty(messageArbitrary, async (message) => {
				const error = new Error(message);
				const storage = createStorage(() =>
					adapterWith({
						statObject: async () => {
							throw error;
						},
						getObject: async () => {
							throw error;
						},
						putObject: async () => {
							throw error;
						},
					}),
				);
				const module = createObjectModule({
					db: createConnectionDb(),
					storage,
				});

				const statResult = await outcome(
					module.statObjectByKey(CONNECTION_ID, "key"),
				);
				expect(statResult.status).toBe("rejected");
				if (statResult.status === "rejected") {
					expect(isObjectError(statResult.error)).toBe(true);
					expect((statResult.error as ObjectError).code).toBe(
						"object_read_failed",
					);
					expect((statResult.error as Error).message).toContain(message);
				}

				const readResult = await outcome(
					module.readObjectByKey(CONNECTION_ID, "key"),
				);
				expect(readResult.status).toBe("rejected");
				if (readResult.status === "rejected") {
					expect(isObjectError(readResult.error)).toBe(true);
					expect((readResult.error as ObjectError).code).toBe(
						"object_read_failed",
					);
					expect((readResult.error as Error).message).toContain(message);
				}

				const writeResult = await outcome(
					module.writeObject({
						connectionId: CONNECTION_ID,
						objectKey: "key",
						body: Buffer.from("payload"),
					}),
				);
				expect(writeResult.status).toBe("rejected");
				if (writeResult.status === "rejected") {
					expect(isObjectError(writeResult.error)).toBe(true);
					expect((writeResult.error as ObjectError).code).toBe(
						"object_write_failed",
					);
					expect((writeResult.error as Error).message).toContain(message);
				}
			}),
			{ numRuns: 80 },
		);
	});

	it("数据库连接查询或 adapterFor 的普通异常保持原样上抛，不吞成 ObjectError", async () => {
		await fc.assert(
			fc.asyncProperty(messageArbitrary, async (message) => {
				const error = new Error(message);
				const moduleFromDbFailure = createObjectModule({
					db: createFailingDb(error),
					storage: createStorage(() => adapterWith({})),
				});
				const moduleFromAdapterForFailure = createObjectModule({
					db: createConnectionDb(),
					storage: createStorage(() => {
						throw error;
					}),
				});

				for (const module of [
					moduleFromDbFailure,
					moduleFromAdapterForFailure,
				]) {
					const statResult = await outcome(
						module.statObjectByKey(CONNECTION_ID, "key"),
					);
					expect(statResult).toEqual({
						status: "rejected",
						error,
					});
					expect(
						statResult.status === "rejected" && isObjectError(statResult.error),
					).toBe(false);

					const readResult = await outcome(
						module.readObjectByKey(CONNECTION_ID, "key"),
					);
					expect(readResult).toEqual({
						status: "rejected",
						error,
					});
					expect(
						readResult.status === "rejected" && isObjectError(readResult.error),
					).toBe(false);

					const writeResult = await outcome(
						module.writeObject({
							connectionId: CONNECTION_ID,
							objectKey: "key",
							body: Buffer.from("payload"),
						}),
					);
					expect(writeResult).toEqual({
						status: "rejected",
						error,
					});
					expect(
						writeResult.status === "rejected" &&
							isObjectError(writeResult.error),
					).toBe(false);
				}
			}),
			{ numRuns: 80 },
		);
	});
});
