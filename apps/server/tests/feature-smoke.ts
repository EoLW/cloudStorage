import { smokeCleanup } from "./smoke-cleanup";

const BASE = (process.env.BASE_URL ?? "http://127.0.0.1:3000").replace(
	/\/+$/,
	"",
);
const WEBDAV_BASE = (
	process.env.WEBDAV_BASE_URL?.trim() || `${BASE}/webdav`
).replace(/\/+$/, "");
const USERNAME = process.env.SMOKE_USERNAME ?? "endmyworld";
const PASSWORD = process.env.SMOKE_PASSWORD;
if (!PASSWORD) throw new Error("请设置 SMOKE_PASSWORD");

const cookies = new Map<string, string>();

function cookieHeader(): string {
	return [...cookies.entries()]
		.map(([key, value]) => `${key}=${value}`)
		.join("; ");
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
		const cookieValue = pair.slice(index + 1);
		if (!cookieValue) cookies.delete(name);
		else cookies.set(name, cookieValue);
	}
}

class RpcHttpError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.name = "RpcHttpError";
		this.status = status;
	}
}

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
		headers: { "content-type": "application/json", cookie: cookieHeader() },
		body: JSON.stringify({ json: input }),
	});
	storeCookies(response.headers);
	const text = await response.text();
	if (!response.ok) {
		const summary = safeErrorSummary(text);
		const detail = summary
			? `${path} ${response.status}（${summary}）`
			: `${path} ${response.status}`;
		throw new RpcHttpError(detail, response.status);
	}
	return (JSON.parse(text) as { json: T }).json;
}

async function http(path: string, init: RequestInit = {}): Promise<Response> {
	const headers = new Headers(init.headers);
	if (!headers.has("cookie")) headers.set("cookie", cookieHeader());
	return fetch(`${BASE}${path}`, { ...init, headers });
}

function step(message: string): void {
	console.log(`✓ ${message}`);
}

async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitArchive(
	taskId: string,
): Promise<{ status: string; resultNodeId: string | null }> {
	for (let index = 0; index < 60; index += 1) {
		const list = await rpc<{
			items: {
				id: string;
				status: string;
				resultNodeId: string | null;
				error: string | null;
			}[];
		}>("archives/list", {});
		const task = list.items.find((item) => item.id === taskId);
		if (task && ["completed", "failed", "cancelled"].includes(task.status)) {
			if (task.status === "failed")
				throw new Error(`后台任务失败：${task.error}`);
			return { status: task.status, resultNodeId: task.resultNodeId };
		}
		await sleep(500);
	}
	throw new Error("等待后台任务超时");
}

const PNG_1PX = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

async function main(): Promise<void> {
	const cleanup = smokeCleanup(rpc);
	try {
		await rpc("auth/login", { identifier: USERNAME, password: PASSWORD });
		cleanup.defer("会话", () => rpc("auth/logout", {}));
		step("登录成功");
		const folderName = `__smoke_${crypto.randomUUID()}`;

		const root = await rpc<{ node: { id: string } }>("files/createFolder", {
			parentId: null,
			name: folderName,
		});
		const rootId = root.node.id;
		cleanup.node(rootId);
		const file = await rpc<{ node: { id: string; name: string } }>(
			"files/createTextFile",
			{
				parentId: rootId,
				name: "文档.md",
				content: "# 标题\n\n内容",
			},
		);
		step("创建测试目录与文本文件");

		await rpc("favorites/toggle", { nodeId: file.node.id });
		await rpc("files/touch", { id: file.node.id });
		const favorites = await rpc<{ items: { id: string }[] }>(
			"favorites/list",
			{},
		);
		const recent = await rpc<{ items: { id: string }[] }>("recent/list", {
			limit: 10,
		});
		if (!favorites.items.some((item) => item.id === file.node.id))
			throw new Error("收藏失败");
		if (!recent.items.some((item) => item.id === file.node.id))
			throw new Error("最近使用失败");
		const search = await rpc<{ items: { id: string }[]; total: number }>(
			"search/query",
			{
				q: "文档",
			},
		);
		if (!search.items.some((item) => item.id === file.node.id))
			throw new Error("搜索失败");
		step("收藏、最近使用、搜索正常");

		await rpc("files/delete", { ids: [file.node.id] });
		const trash = await rpc<{ items: { id: string; deletedAt: string }[] }>(
			"trash/list",
			{},
		);
		if (!trash.items.some((item) => item.id === file.node.id))
			throw new Error("回收站列表失败");
		step("删除进入回收站");

		const recreated = await rpc<{ node: { id: string } }>(
			"files/createTextFile",
			{
				parentId: rootId,
				name: "文档.md",
				content: "同名覆盖测试",
			},
		);
		const restored = await rpc<{
			restored: string[];
			failed: { id: string; reason: string }[];
		}>("trash/restore", { ids: [file.node.id], conflict: "suffix" });
		if (!restored.restored.includes(file.node.id)) throw new Error("恢复失败");
		const listWithSuffix = await rpc<{ items: { id: string; name: string }[] }>(
			"files/list",
			{
				parentId: rootId,
			},
		);
		if (!listWithSuffix.items.some((item) => item.name.includes("(1)"))) {
			throw new Error("恢复冲突未追加后缀");
		}
		step("回收站恢复并按后缀处理重名");
		await rpc("files/delete", { ids: [recreated.node.id] });

		const secret = crypto.randomUUID();
		const passwordShare = await rpc<{ share: { id: string }; token: string }>(
			"shares/create",
			{
				nodeId: rootId,
				password: secret,
				expiresIn: "7d",
			},
		);
		cleanup.share(passwordShare.share.id);
		const info = await rpc<{ requiresPassword: boolean; unlocked: boolean }>(
			"publicShares/info",
			{ token: passwordShare.token },
		);
		if (!info.requiresPassword || info.unlocked)
			throw new Error("分享密码状态错误");
		let deniedStatus: number | null = null;
		try {
			await rpc("publicShares/list", { token: passwordShare.token });
		} catch (error) {
			if (error instanceof RpcHttpError && error.status === 403) {
				deniedStatus = error.status;
			} else {
				throw error;
			}
		}
		if (deniedStatus !== 403) throw new Error("未解锁分享不应可访问");
		await rpc("publicShares/unlock", {
			token: passwordShare.token,
			password: secret,
		});
		const sharedList = await rpc<{ items: { id: string }[] }>(
			"publicShares/list",
			{
				token: passwordShare.token,
			},
		);
		if (!sharedList.items.length) throw new Error("解锁后分享列表为空");
		const zipResponse = await http(
			`/data/shares/${passwordShare.token}/zip?nodeId=${rootId}`,
		);
		if (!zipResponse.ok) throw new Error(`分享 ZIP 失败 ${zipResponse.status}`);
		const zipBytes = Buffer.from(await zipResponse.arrayBuffer());
		if (zipBytes.subarray(0, 2).toString() !== "PK")
			throw new Error("分享 ZIP 内容不合法");
		step("分享密码、访客会话与文件夹 ZIP 正常");

		const archive = await rpc<{ task: { id: string } }>("archives/create", {
			nodeIds: [file.node.id],
			name: "打包测试.zip",
		});
		const zipDone = cleanup.defer(archive.task.id, () =>
			rpc("archives/cancel", { id: archive.task.id }),
		);
		const archiveResult = await waitArchive(archive.task.id);
		if (!archiveResult.resultNodeId) throw new Error("ZIP 任务未生成文件");
		zipDone();
		cleanup.node(archiveResult.resultNodeId);
		step("异步 ZIP 压缩完成");

		const extract = await rpc<{ task: { id: string } }>("archives/extract", {
			nodeId: archiveResult.resultNodeId,
		});
		const extractDone = cleanup.defer(extract.task.id, () =>
			rpc("archives/cancel", { id: extract.task.id }),
		);
		const extractResult = await waitArchive(extract.task.id);
		if (!extractResult.resultNodeId) throw new Error("解压归档未生成文件夹");
		extractDone();
		cleanup.node(extractResult.resultNodeId);
		const extracted = await rpc<{ items: { name: string }[] }>("files/list", {
			parentId: extractResult.resultNodeId,
		});
		if (!extracted.items.length) throw new Error("解压目录为空");
		step(`异步解压完成，得到 ${extracted.items.length} 个项目`);

		const upload = await rpc<{
			task: { id: string };
		}>("uploads/create", {
			parentId: rootId,
			name: "缩略图.png",
			size: PNG_1PX.length,
			mimeType: "image/png",
		});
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
		const uploadResponse = await http(
			`/data/uploads/${upload.task.id}/chunks?offset=0`,
			{
				method: "POST",
				headers: {
					"content-type": "application/octet-stream",
					"content-length": String(PNG_1PX.length),
					"x-upload-lease": lease.leaseId,
				},
				body: PNG_1PX,
			},
		);
		if (!uploadResponse.ok) throw new Error("PNG 上传失败");
		const pngNode = await rpc<{ node: { id: string } }>("uploads/complete", {
			id: upload.task.id,
			leaseId: lease.leaseId,
		});
		completedUpload();
		await sleep(1500);
		const thumbnail = await http(`/data/nodes/${pngNode.node.id}/thumbnail`);
		step(`缩略图端点返回 ${thumbnail.status}`);

		const credential = await rpc<{
			credential: { id: string; username: string };
			password: string;
		}>("webdav/createCredential", { name: folderName });
		cleanup.credential(credential.credential.id);
		const basic = Buffer.from(
			`${credential.credential.username}:${credential.password}`,
		).toString("base64");
		const dav = (method: string, path: string, init: RequestInit = {}) =>
			fetch(`${WEBDAV_BASE}/${folderName}${path}`, {
				...init,
				method,
				headers: {
					authorization: `Basic ${basic}`,
					...(init.headers as Record<string, string> | undefined),
				},
			});
		const mkcol = await dav("MKCOL", "/dav-test/");
		if (mkcol.status !== 201) throw new Error(`MKCOL 失败 ${mkcol.status}`);
		const put = await dav("PUT", "/dav-test/hello.txt", {
			headers: { "content-type": "text/plain" },
			body: "webdav hello",
		});
		if (!put.ok) throw new Error(`PUT 失败 ${put.status}`);
		const get = await dav("GET", "/dav-test/hello.txt");
		if ((await get.text()) !== "webdav hello")
			throw new Error("WebDAV GET 内容不一致");
		const copy = await dav("COPY", "/dav-test/hello.txt", {
			headers: {
				destination: `${WEBDAV_BASE}/${folderName}/dav-test/copy.txt`,
			},
		});
		if (!copy.ok) throw new Error(`COPY 失败 ${copy.status}`);
		const move = await dav("MOVE", "/dav-test/copy.txt", {
			headers: {
				destination: `${WEBDAV_BASE}/${folderName}/dav-test/moved.txt`,
			},
		});
		if (!move.ok) throw new Error(`MOVE 失败 ${move.status}`);
		const lock = await dav("LOCK", "/dav-test/hello.txt", {
			headers: { timeout: "Second-600", "content-type": "application/xml" },
			body: '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>',
		});
		const lockToken = lock.headers.get("lock-token");
		if (lock.status !== 200 || !lockToken)
			throw new Error(`LOCK 失败 ${lock.status}`);
		const lockDone = cleanup.defer("WebDAV 锁", async () => {
			const result = await dav("UNLOCK", "/dav-test/hello.txt", {
				headers: { "lock-token": lockToken },
			});
			if (result.status !== 204) throw new Error("解锁失败");
		});
		const blocked = await dav("PUT", "/dav-test/hello.txt", {
			body: "blocked",
		});
		if (blocked.status !== 423)
			throw new Error(`锁定后写入应返回 423，实际 ${blocked.status}`);
		const unlock = await dav("UNLOCK", "/dav-test/hello.txt", {
			headers: { "lock-token": lockToken },
		});
		if (unlock.status !== 204) throw new Error(`UNLOCK 失败 ${unlock.status}`);
		lockDone();
		const remove = await dav("DELETE", "/dav-test/");
		if (remove.status !== 204) throw new Error(`DELETE 失败 ${remove.status}`);
		step("WebDAV MKCOL/PUT/GET/COPY/MOVE/LOCK/UNLOCK/DELETE 正常");

		const { smtp } = await rpc<{ smtp: { configured: boolean } }>(
			"settings/get",
			{},
		);
		if (smtp.configured) {
			step("SMTP 已配置，跳过会向外部发信的邀请");
		} else {
			const email = `smoke-${crypto.randomUUID()}@example.com`;
			const deleteAdmin = async () => {
				const { items } = await rpc<{ items: { id: string; email: string }[] }>(
					"admin/list",
					{},
				);
				const admin = items.find((item) => item.email === email);
				if (!admin) throw new Error("找不到临时管理员");
				await rpc("admin/delete", { userId: admin.id });
			};
			const invitation = await rpc<{
				mode: string;
				inviteId: string;
				temporaryPassword?: string;
			}>("admin/invite", { email, name: "冒烟管理员" });
			if (invitation.mode === "email") {
				cleanup.defer(invitation.inviteId, () =>
					rpc("admin/revokeInvite", { inviteId: invitation.inviteId }),
				);
			}
			if (!invitation.temporaryPassword) throw new Error("未收到临时口令");
			const done = cleanup.defer(email, deleteAdmin);
			await deleteAdmin();
			done();
			step("邀请与删除临时管理员正常");
		}

		const audit = await rpc<{ items: { action: string }[]; total: number }>(
			"audit/list",
			{
				limit: 50,
			},
		);
		const actions = new Set(audit.items.map((item) => item.action));
		for (const required of [
			"auth.login",
			"file.upload",
			"share.create",
			"webdav.write",
		]) {
			if (!actions.has(required)) throw new Error(`缺少审计动作 ${required}`);
		}
		const csv = await rpc<{ csv: string }>("audit/exportCsv", {});
		if (!csv.csv.includes("action")) throw new Error("CSV 导出失败");
		step(`审计日志 ${audit.items.length} 条，CSV 可导出`);

		const storageStatus = await rpc<{ readOnly: boolean }>(
			"storage/status",
			{},
		);
		const storageList = await rpc<{
			items: unknown[];
			usage: { usedBytes: number };
		}>("storage/list", {});
		step(
			`存储状态 readOnly=${storageStatus.readOnly}，连接 ${storageList.items.length} 个，已用 ${storageList.usage.usedBytes} 字节`,
		);

		const settings = await rpc<{ quota: unknown; auditRetentionDays: number }>(
			"settings/get",
			{},
		);
		const health = await rpc<Record<string, boolean>>("settings/health", {});
		step(
			`设置读取正常，审计保留 ${settings.auditRetentionDays} 天，健康 ${JSON.stringify(health)}`,
		);
	} finally {
		await cleanup.finish();
	}
	if (!process.exitCode) console.log("\n功能冒烟测试全部通过");
}

await main();
