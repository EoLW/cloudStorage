import { serve } from "@hono/node-server";

import { createApp } from "./app";
import { createServices } from "./services";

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

const shutdown = async () => {
	server.close();
	await deps.close();
	process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
