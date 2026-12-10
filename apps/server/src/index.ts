import { createUploadTaskModule } from "@cloudstorage/api/uploads";
import { serve } from "@hono/node-server";

import { createApp } from "./app";
import { createServices } from "./services";
import { systemContext } from "./system-context";

const deps = createServices();
const app = createApp(deps);
const port = Number(deps.env.PORT || process.env.PORT || 3000) || 3000;

const server = serve(
	{
		fetch: app.fetch,
		port,
	},
	(info) => {
		console.log(`私人云盘 API 已启动：http://localhost:${info.port}`);
	},
);

// 启动对账一次：只删「目录里有、任务表里无」的临时分片，且不阻塞服务可用。
void createUploadTaskModule(systemContext(deps))
	.cleanup({ mode: "orphans" })
	.then((report) => {
		if (report.removedOrphans > 0) {
			console.info(
				`[api] 启动孤儿扫描清理了 ${report.removedOrphans} 个临时分片`,
			);
		}
	})
	.catch((error: unknown) => {
		console.error("[api] 启动孤儿扫描失败", (error as Error).message);
	});

const shutdown = async () => {
	server.close();
	await deps.close();
	process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
