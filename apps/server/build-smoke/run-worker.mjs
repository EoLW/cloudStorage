import { createRequire, registerHooks } from "node:module";
import { Readable } from "node:stream";

// 在独立 Node 进程中模拟缺少原生图片依赖，禁止非图片任务提前加载 sharp。
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "sharp") throw new Error("文档索引不应加载 sharp");
		return nextResolve(specifier, context);
	},
});

const { handleWorkerJob } = await import("../dist/worker.mjs");
const requireFromDb = createRequire(
	new URL("../../../packages/db/package.json", import.meta.url),
);
const { drizzle } = requireFromDb("drizzle-orm/node-postgres");
if (!process.env.DATABASE_URL) throw new Error("缺少 Vitest 测试库配置");
const payload = JSON.parse(process.env.WORKER_VERIFY_PAYLOAD);
const objects = new Map([
	[payload.pdfKey, Buffer.from(payload.pdfBase64, "base64")],
	[payload.docxKey, Buffer.from(payload.docxBase64, "base64")],
]);
const db = drizzle(process.env.DATABASE_URL);
const storage = {
	rootDir: "/memory",
	adapterFor() {
		return {
			async getObject(key) {
				const buf = objects.get(key);
				if (!buf) throw new Error(`测试对象不存在：${key}`);
				return {
					stream: Readable.from([Buffer.from(buf)]),
					size: buf.length,
					contentLength: buf.length,
				};
			},
		};
	},
	async removeThumbnail() {},
};
const deps = {
	db,
	storage,
	queue: {
		async enqueue() {},
		async health() {
			return true;
		},
	},
	env: { STORAGE_ENCRYPTION_KEY: payload.encryptionKey },
};
try {
	await handleWorkerJob(deps, {
		name: "ai.index",
		data: { nodeId: payload.pdfNodeId },
	});
	await handleWorkerJob(deps, {
		name: "ai.index",
		data: { nodeId: payload.docxNodeId },
	});
	console.log(`NODE_WORKER_DIST_OK:${process.version}`);
} finally {
	await db.$client?.end?.();
}
