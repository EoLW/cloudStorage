import { createHash } from "node:crypto";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3100";

type RpcResult<T> = { json: T };

let cookie = "";

async function rpc<T>(path: string, input: unknown): Promise<T> {
	const response = await fetch(`${BASE}/rpc/${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(cookie ? { cookie } : {}),
		},
		body: JSON.stringify({ json: input }),
	});
	const setCookies =
		typeof response.headers.getSetCookie === "function"
			? response.headers.getSetCookie()
			: [];
	if (setCookies.length) {
		cookie = setCookies.map((value) => value.split(";")[0]).join("; ");
	}
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`${path} 失败 ${response.status}: ${text}`);
	}
	const payload = JSON.parse(text) as RpcResult<T>;
	return payload.json;
}

function step(message: string): void {
	console.log(`✓ ${message}`);
}

async function main(): Promise<void> {
	const login = await rpc<{ mustChangePassword: boolean }>("auth/login", {
		identifier: "endmyworld",
		password: process.env.SMOKE_OLD_PASSWORD ?? "12345678",
	});
	step(`登录成功，mustChangePassword=${login.mustChangePassword}`);

	const session = await rpc<{ user: { username: string } } | null>(
		"auth/session",
		{},
	);
	if (!session) throw new Error("会话恢复失败");
	step(`会话恢复为 ${session.user.username}`);

	if (login.mustChangePassword) {
		const newPassword = process.env.SMOKE_NEW_PASSWORD ?? "SmokeTest!2345";
		await rpc("auth/changePassword", {
			currentPassword: process.env.SMOKE_OLD_PASSWORD ?? "12345678",
			newPassword,
		});
		step("修改初始密码成功");
		cookie = "";
		await rpc("auth/login", {
			identifier: "endmyworld",
			password: newPassword,
		});
		step("使用新密码重新登录成功");
	}

	const folder = await rpc<{ node: { id: string } }>("files/createFolder", {
		parentId: null,
		name: `冒烟测试-${Date.now()}`,
	});
	step(`创建文件夹 ${folder.node.id}`);

	const rootList = await rpc<{ items: { id: string; type: string }[] }>(
		"files/list",
		{
			parentId: null,
		},
	);
	if (!rootList.items.some((item) => item.id === folder.node.id)) {
		throw new Error("文件夹未出现在列表中");
	}
	step("文件夹出现在列表");

	const textFile = await rpc<{ node: { id: string; name: string } }>(
		"files/createTextFile",
		{
			parentId: folder.node.id,
			name: "说明.txt",
			content: "hello cloud storage",
		},
	);
	step(`创建文本文件 ${textFile.node.name}`);

	const content = Buffer.from("chunked upload content", "utf8");
	const upload = await rpc<{
		task?: { id: string; mode: string };
		mode?: string;
		chunkSize?: number;
		skipped?: boolean;
	}>("uploads/create", {
		parentId: folder.node.id,
		name: "分片.txt",
		size: content.length,
		mimeType: "text/plain",
		conflict: "keepBoth",
	});
	if (!upload.task) throw new Error("未创建上传任务");
	step(`创建上传任务 mode=${upload.mode}`);
	const lease = await rpc<{ leaseId?: string | null }>("uploads/lease", {
		id: upload.task.id,
		action: "acquire",
	});
	if (!lease.leaseId) throw new Error("未取得上传租约");
	const checksum = createHash("sha256").update(content).digest("hex");
	const chunkResponse = await fetch(
		`${BASE}/data/uploads/${upload.task.id}/chunks?offset=0`,
		{
			method: "POST",
			headers: {
				cookie,
				"content-type": "application/octet-stream",
				"content-length": String(content.length),
				"x-chunk-checksum": checksum,
				"x-upload-lease": lease.leaseId,
			},
			body: content,
		},
	);
	if (!chunkResponse.ok) {
		throw new Error(
			`分片上传失败 ${chunkResponse.status}: ${await chunkResponse.text()}`,
		);
	}
	step(`分片写入 ${await chunkResponse.text()}`);
	const completed = await rpc<{ node: { id: string } }>("uploads/complete", {
		id: upload.task.id,
		leaseId: lease.leaseId,
	});
	step(`完成上传 ${completed.node.id}`);

	const range = await fetch(`${BASE}/data/nodes/${completed.node.id}/content`, {
		headers: { cookie, range: "bytes=0-6" },
	});
	if (range.status !== 206) throw new Error(`Range 请求失败 ${range.status}`);
	step(`Range 预览返回 206，内容片段 ${await range.text()}`);

	const share = await rpc<{ token: string; url: string }>("shares/create", {
		nodeId: completed.node.id,
		expiresIn: "forever",
	});
	step(`创建分享 ${share.url}`);
	const info = await fetch(`${BASE}/data/shares/${share.token}`);
	const infoBody = (await info.json()) as {
		nodeType: string;
		unlocked: boolean;
	};
	step(`分享信息 nodeType=${infoBody.nodeType} unlocked=${infoBody.unlocked}`);
	const shareDownload = await fetch(
		`${BASE}/data/shares/${share.token}/nodes/${completed.node.id}/download`,
	);
	if (!shareDownload.ok)
		throw new Error(`分享下载失败 ${shareDownload.status}`);
	step(`分享下载内容 ${await shareDownload.text()}`);

	const credential = await rpc<{
		credential: { username: string };
		password: string;
	}>("webdav/createCredential", { name: "冒烟测试" });
	const basic = Buffer.from(
		`${credential.credential.username}:${credential.password}`,
	).toString("base64");
	const propfind = await fetch(`${BASE}/webdav/`, {
		method: "PROPFIND",
		headers: { authorization: `Basic ${basic}`, depth: "1" },
	});
	const propfindBody = await propfind.text();
	if (propfind.status !== 207) {
		throw new Error(`WebDAV PROPFIND 失败 ${propfind.status}: ${propfindBody}`);
	}
	step(`WebDAV PROPFIND 返回 207，响应 ${propfindBody.length} 字节`);

	const health = await fetch(`${BASE}/health`);
	step(`健康检查 ${health.status} ${await health.text()}`);

	console.log("\n冒烟测试全部通过");
}

await main();
