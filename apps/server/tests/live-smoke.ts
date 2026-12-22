import { createHash } from "node:crypto";
import { smokeCleanup } from "./smoke-cleanup";

const BASE = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(
	/\/+$/,
	"",
);
const WEBDAV_BASE = (
	process.env.WEBDAV_BASE_URL?.trim() || `${BASE}/webdav`
).replace(/\/+$/, "");

const USERNAME = process.env.SMOKE_USERNAME ?? "endmyworld";
const PASSWORD = process.env.SMOKE_OLD_PASSWORD ?? process.env.SMOKE_PASSWORD;
if (!PASSWORD) throw new Error("请设置 SMOKE_OLD_PASSWORD");
type RpcResult<T> = { json: T };

let cookie = "";

const SENSITIVE_ERROR_TEXT = /password|token|secret|cookie|authorization/i;

function safeErrorSummary(text: string): string {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return "";
	}
	if (!parsed || typeof parsed !== "object") return "";
	const candidates: string[] = [];
	const collect = (value: unknown) => {
		if (typeof value === "string" && value.trim()) {
			candidates.push(value.trim());
		}
	};
	const record = parsed as Record<string, unknown>;
	collect(record.code);
	collect(record.message);
	const inner = record.json;
	if (inner && typeof inner === "object") {
		const innerRecord = inner as Record<string, unknown>;
		collect(innerRecord.code);
		collect(innerRecord.message);
	}
	for (const candidate of candidates) {
		if (SENSITIVE_ERROR_TEXT.test(candidate)) continue;
		return candidate.length > 160 ? `${candidate.slice(0, 159)}…` : candidate;
	}
	return "";
}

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
		const summary = safeErrorSummary(text);
		throw new Error(
			summary
				? `${path} 失败 ${response.status}（${summary}）`
				: `${path} 失败 ${response.status}`,
		);
	}
	const payload = JSON.parse(text) as RpcResult<T>;
	return payload.json;
}

function step(message: string): void {
	console.log(`✓ ${message}`);
}

async function main(): Promise<void> {
	const cleanup = smokeCleanup(rpc);
	try {
		const login = await rpc<{ mustChangePassword: boolean }>("auth/login", {
			identifier: USERNAME,
			password: PASSWORD,
		});
		cleanup.defer("会话", () => rpc("auth/logout", {}));
		step(`登录成功，mustChangePassword=${login.mustChangePassword}`);

		const session = await rpc<{ user: { username: string } } | null>(
			"auth/session",
			{},
		);
		if (!session) throw new Error("会话恢复失败");
		step(`会话恢复为 ${session.user.username}`);

		if (login.mustChangePassword) {
			const newPassword = process.env.SMOKE_NEW_PASSWORD;
			if (!newPassword)
				throw new Error("账号要求首次改密，需显式设置 SMOKE_NEW_PASSWORD");
			await rpc("auth/changePassword", {
				currentPassword: PASSWORD,
				newPassword,
			});
			step("修改初始密码成功");
			cookie = "";
			await rpc("auth/login", {
				identifier: USERNAME,
				password: newPassword,
			});
			step("使用新密码重新登录成功");
		}

		const folder = await rpc<{ node: { id: string } }>("files/createFolder", {
			parentId: null,
			name: `__smoke_${crypto.randomUUID()}`,
		});
		cleanup.node(folder.node.id);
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
		const pendingUpload: { id: string; leaseId?: string } = {
			id: upload.task.id,
		};
		const completedUpload = cleanup.defer(upload.task.id, () =>
			rpc("uploads/cancel", pendingUpload),
		);
		const lease = await rpc<{ leaseId?: string | null }>("uploads/lease", {
			id: upload.task.id,
			action: "acquire",
		});
		if (!lease.leaseId) throw new Error("未取得上传租约");
		pendingUpload.leaseId = lease.leaseId;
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
			throw new Error(`分片上传失败 ${chunkResponse.status}`);
		}
		step(`分片写入 ${await chunkResponse.text()}`);
		const completed = await rpc<{ node: { id: string } }>("uploads/complete", {
			id: upload.task.id,
			leaseId: lease.leaseId,
		});
		completedUpload();
		step(`完成上传 ${completed.node.id}`);

		const range = await fetch(
			`${BASE}/data/nodes/${completed.node.id}/content`,
			{
				headers: { cookie, range: "bytes=0-6" },
			},
		);
		if (range.status !== 206) throw new Error(`Range 请求失败 ${range.status}`);
		step(`Range 预览返回 206，内容片段 ${await range.text()}`);

		const share = await rpc<{ token: string; share: { id: string } }>(
			"shares/create",
			{
				nodeId: completed.node.id,
				expiresIn: "forever",
			},
		);
		cleanup.share(share.share.id);
		step("创建分享");
		const info = await fetch(`${BASE}/data/shares/${share.token}`);
		const infoBody = (await info.json()) as {
			nodeType: string;
			unlocked: boolean;
		};
		step(
			`分享信息 nodeType=${infoBody.nodeType} unlocked=${infoBody.unlocked}`,
		);
		const shareDownload = await fetch(
			`${BASE}/data/shares/${share.token}/nodes/${completed.node.id}/download`,
		);
		if (!shareDownload.ok)
			throw new Error(`分享下载失败 ${shareDownload.status}`);
		step(`分享下载内容 ${await shareDownload.text()}`);

		const credential = await rpc<{
			credential: { id: string; username: string };
			password: string;
		}>("webdav/createCredential", { name: `冒烟测试-${crypto.randomUUID()}` });
		cleanup.credential(credential.credential.id);
		const basic = Buffer.from(
			`${credential.credential.username}:${credential.password}`,
		).toString("base64");
		const propfind = await fetch(`${WEBDAV_BASE}/`, {
			method: "PROPFIND",
			headers: { authorization: `Basic ${basic}`, depth: "1" },
		});
		const propfindBody = await propfind.text();
		if (propfind.status !== 207) {
			throw new Error(`WebDAV PROPFIND 失败 ${propfind.status}`);
		}
		step(`WebDAV PROPFIND 返回 207，响应 ${propfindBody.length} 字节`);

		const health = await fetch(`${BASE}/health`);
		step(`健康检查 ${health.status} ${await health.text()}`);
	} finally {
		await cleanup.finish();
	}
	if (!process.exitCode) console.log("\n冒烟测试全部通过");
}

await main();
