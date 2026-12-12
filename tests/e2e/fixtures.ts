import { test as base, expect } from "@playwright/test";
import pg from "pg";

import { loadRootEnv } from "./root-env";

loadRootEnv(process.cwd());

/**
 * 每个测试结束后清理服务端持久化的上传任务。
 *
 * 上传任务是跨页面恢复的产品能力，但测试之间共享同一个数据库：前一个用例
 * 留下的「请重新选择原文件」任务会在后续页面恢复出上传队列，遮挡按钮点击、
 * 并让「上传完成」类断言永远等不到。这里在 fixture 层统一清理，避免用例之间
 * 互相污染（清理失败不影响测试结论，只记录日志）。
 */
async function clearPersistedUploads(): Promise<void> {
	const connectionString = process.env.DATABASE_URL;
	if (!connectionString) return;
	const client = new pg.Client({ connectionString });
	await client.connect();
	try {
		await client.query("delete from upload_parts");
		await client.query("delete from upload_tasks");
	} finally {
		await client.end();
	}
}

export const test = base.extend({
	page: async ({ page }, use) => {
		await use(page);
		await clearPersistedUploads().catch((error: unknown) => {
			console.warn(
				"[e2e] 清理上传任务失败：",
				error instanceof Error ? error.message : String(error),
			);
		});
	},
});

export { expect };
