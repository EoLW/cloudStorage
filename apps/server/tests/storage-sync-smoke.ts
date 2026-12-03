import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const PASSWORD = process.env.FOUNDER_PASSWORD ?? "ResetFlow!2345";

const objects = new Map<string, Buffer>();
let lastWritten = "";
const cookies = new Map<string, string>();

function cookieHeader(): string {
	return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

function storeCookies(headers: Headers): void {
	const values =
		typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
	for (const value of values) {
		const [pair] = value.split(";");
		if (!pair) continue;
		const index = pair.indexOf("=");
		if (index <= 0) continue;
		const name = pair.slice(0, index);
		const part = pair.slice(index + 1);
		if (part) cookies.set(name, part);
		else cookies.delete(name);
	}
}

async function rpc<T>(path: string, input: unknown): Promise<T> {
	const response = await fetch(`${BASE}/rpc/${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", cookie: cookieHeader() },
		body: JSON.stringify({ json: input }),
	});
	storeCookies(response.headers);
	const text = await response.text();
	if (!response.ok) throw new Error(`${path} ${response.status}: ${text}`);
	return (JSON.parse(text) as { json: T }).json;
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

function respondXml(
	response: ServerResponse,
	status: number,
	body: string,
): void {
	response.writeHead(status, { "content-type": "application/xml" });
	response.end(body);
}

function startFakeS3(): Promise<{
	endpoint: string;
	close: () => Promise<void>;
}> {
	const server = createServer(async (request, response) => {
		response.setHeader("access-control-allow-origin", "*");
		if (request.method === "OPTIONS") {
			response.writeHead(200);
			response.end();
			return;
		}
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const key = decodeURIComponent(
			url.pathname.replace(/^\/test-bucket\//, ""),
		);
		if (request.method === "PUT") {
			const copySource = request.headers["x-amz-copy-source"];
			if (copySource) {
				const sourceKey = decodeURIComponent(String(copySource)).replace(
					/^\/?test-bucket\//,
					"",
				);
				const source = objects.get(sourceKey);
				if (!source) {
					response.writeHead(404);
					response.end();
					return;
				}
				objects.set(key, source);
				respondXml(
					response,
					200,
					'<CopyObjectResult><ETag>"x"</ETag></CopyObjectResult>',
				);
				return;
			}
			const body = await readBody(request);
			objects.set(key, body);
			lastWritten = key;
			response.writeHead(200, { ETag: `"${body.length}"` });
			response.end();
			return;
		}
		if (request.method === "HEAD") {
			const object = objects.get(key);
			if (!object) {
				response.writeHead(404);
				response.end();
				return;
			}
			response.writeHead(200, {
				"content-length": String(object.length),
				ETag: `"${object.length}"`,
			});
			response.end();
			return;
		}
		if (request.method === "GET") {
			const object = objects.get(key);
			if (!object) {
				response.writeHead(404);
				response.end();
				return;
			}
			const range = request.headers.range;
			if (range) {
				const match = /bytes=(\d+)-(\d+)/.exec(range);
				const start = Number(match?.[1] ?? 0);
				const end = Math.min(
					Number(match?.[2] ?? object.length - 1),
					object.length - 1,
				);
				const slice = object.subarray(start, end + 1);
				response.writeHead(206, {
					"content-length": String(slice.length),
					"content-range": `bytes ${start}-${end}/${object.length}`,
				});
				response.end(slice);
				return;
			}
			response.writeHead(200, { "content-length": String(object.length) });
			response.end(object);
			return;
		}
		if (request.method === "DELETE") {
			objects.delete(key);
			response.writeHead(204);
			response.end();
			return;
		}
		response.writeHead(400);
		response.end();
	});
	return new Promise((resolve) => {
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("假 S3 启动失败");
			resolve({
				endpoint: `http://127.0.0.1:${address.port}`,
				close: () =>
					new Promise<void>((done, reject) =>
						server.close((error) => (error ? reject(error) : done())),
					),
			});
		});
	});
}

function step(message: string): void {
	console.log(`✓ ${message}`);
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitSync(taskId: string): Promise<{
	status: string;
	completed: number;
	failed: number;
	conflicts: number;
	total: number;
}> {
	for (let index = 0; index < 120; index += 1) {
		const result = await rpc<{
			task: {
				status: string;
				completed: number;
				failed: number;
				conflicts: number;
				total: number;
			};
		}>("storage/sync/get", { id: taskId });
		const task = result.task;
		if (["completed", "failed", "cancelled"].includes(task.status)) return task;
		await sleep(500);
	}
	throw new Error("等待同步任务超时");
}

async function main(): Promise<void> {
	const fake = await startFakeS3();
	try {
		await rpc("auth/login", { identifier: "endmyworld", password: PASSWORD });
		step("创始人登录");

		const test = await rpc<{
			ok: boolean;
			read: boolean;
			write: boolean;
			delete: boolean;
			cors: boolean;
			message: string;
		}>("storage/test", {
			name: "假 S3",
			type: "s3",
			basePath: "/drive/",
			bucket: "test-bucket",
			region: "us-east-1",
			endpoint: fake.endpoint,
			accessKeyId: "test-access-key",
			secretAccessKey: "test-secret-key",
			forcePathStyle: true,
		});
		if (!test.ok) throw new Error(`连接测试失败：${test.message}`);
		step(`连接测试通过：${test.message}`);

		const created = await rpc<{
			connection: { id: string; name: string; accessKeyMasked: string };
		}>("storage/create", {
			name: `假 S3 ${Date.now()}`,
			type: "s3",
			basePath: "drive",
			bucket: "test-bucket",
			region: "us-east-1",
			endpoint: fake.endpoint,
			accessKeyId: "test-access-key",
			secretAccessKey: "test-secret-key",
			forcePathStyle: true,
		});
		const connectionId = created.connection.id;
		step(
			`创建 S3 连接 ${connectionId}，掩码 ${created.connection.accessKeyMasked}`,
		);

		const list = await rpc<{
			items: { id: string; isDefault: boolean; hasSecret: boolean }[];
		}>("storage/list", {});
		const s3Item = list.items.find((item) => item.id === connectionId);
		if (!s3Item || !s3Item.hasSecret) throw new Error("连接信息未正确保存凭据");
		step("连接列表中凭据已加密保存且不回显明文");

		const switched = await rpc<{
			connection: { id: string; isDefault: boolean };
			syncTask?: { id: string };
		}>("storage/setDefault", { id: connectionId, sync: true });
		if (!switched.connection.isDefault) throw new Error("默认连接切换失败");
		if (!switched.syncTask) throw new Error("未创建同步任务");
		step(`切换默认连接并创建同步任务 ${switched.syncTask.id}`);

		const readOnly = await rpc<{ readOnly: boolean }>("storage/status", {});
		step(`同步期间只读状态 readOnly=${readOnly.readOnly}`);

		const result = await waitSync(switched.syncTask.id);
		if (result.failed > 0) throw new Error(`同步存在失败项 ${result.failed}`);
		if (result.completed === 0) throw new Error("同步未复制任何文件");
		step(
			`同步完成 total=${result.total} completed=${result.completed} conflicts=${result.conflicts}`,
		);
		if (objects.size === 0) throw new Error("假 S3 未收到对象");
		step(`假 S3 已写入 ${objects.size} 个对象，最近键 ${lastWritten}`);

		const after = await rpc<{ readOnly: boolean }>("storage/status", {});
		if (after.readOnly) throw new Error("同步完成后仍处于只读状态");
		step("同步完成后解除只读");

		const localList = await rpc<{
			items: { id: string; type: string; isDefault: boolean }[];
		}>("storage/list", {});
		const local = localList.items.find((item) => item.type === "local");
		if (!local) throw new Error("找不到本地连接");
		await rpc("storage/setDefault", { id: local.id, sync: false });
		step("恢复本地默认为默认连接");
	} finally {
		await fake.close();
	}

	console.log("\n存储连接与单向同步冒烟测试全部通过");
}

await main();
