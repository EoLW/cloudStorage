import {
	AI_CONFIG_SETTING_KEY,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	createAiModule,
} from "@cloudstorage/api/ai";
import {
	createFileSpace,
	createScopedFileSpace,
} from "@cloudstorage/api/file-space";
import {
	getConnectionUsage,
	getDefaultConnection,
} from "@cloudstorage/api/lib/nodes";
import {
	getQuotaSettings,
	saveQuotaSettings,
} from "@cloudstorage/api/lib/settings";
import {
	aiDocumentIndexes,
	appSettings,
	auditLogs,
	driveNodes,
	eq,
	mcpCredentials,
	objectPlacements,
	storageConnections,
	syncTasks,
	user,
} from "@cloudstorage/db";
import { sha256Hex } from "@cloudstorage/storage";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	expect,
	it,
	vi,
} from "vitest";
import { createApp } from "../src/app";
import {
	createMcpTestServices,
	type McpTestServer,
	startMcpTestServer,
} from "./helpers/mcp-harness";

const deps = createMcpTestServices();
const { db, env, storage, queue } = deps;
const space = createFileSpace(deps);
const owner = `mcp_write_${crypto.randomUUID()}`;
const credentialId = crypto.randomUUID();
const token = crypto.randomUUID();
let rootId: string;
let connectionId: string;
let server: McpTestServer;
let client: Client;

beforeAll(async () => {
	await db
		.insert(user)
		.values({ id: owner, name: owner, email: `${owner}@example.test` });
	const connection = await getDefaultConnection(db);
	connectionId = connection?.id ?? owner;
	if (!connection)
		await db
			.insert(storageConnections)
			.values({ id: owner, name: owner, type: "local", isDefault: true });
	server = await startMcpTestServer(createApp(deps).fetch);
});

beforeEach(async () => {
	rootId = (await space.createFolder({ name: owner, actorId: owner })).id;
	await db.insert(mcpCredentials).values({
		id: credentialId,
		userId: owner,
		name: "整理助手",
		tokenPrefix: token.slice(0, 12),
		tokenHash: sha256Hex(token),
		permission: "readWrite",
		scopedToRoot: true,
		rootNodeId: rootId,
	});
	client = await server.connect(token);
});

afterEach(async () => {
	await client?.close();
	await db.delete(syncTasks).where(eq(syncTasks.id, owner));
	await db.delete(mcpCredentials).where(eq(mcpCredentials.id, credentialId));
	await db.delete(driveNodes).where(eq(driveNodes.createdById, owner));
	await db.delete(auditLogs).where(eq(auditLogs.actorId, owner));
	storage.clear();
	queue.clear();
});
afterAll(async () => {
	await server?.close();
	await db.delete(storageConnections).where(eq(storageConnections.id, owner));
	await db.delete(user).where(eq(user.id, owner));
	await deps.close();
});

function call(name: string, args: Record<string, unknown>) {
	return client.callTool({ name, arguments: args });
}

async function success(name: string, args: Record<string, unknown>) {
	const result = await call(name, args);
	expect(result, name).toMatchObject({
		structuredContent: { id: expect.any(String) },
	});
	expect(result.isError).not.toBe(true);
	return result.structuredContent as { id: string; path: string };
}

const logs = () =>
	db.select().from(auditLogs).where(eq(auditLogs.actorId, owner));
const nodes = () =>
	db
		.select()
		.from(driveNodes)
		.where(eq(driveNodes.createdById, owner))
		.orderBy(driveNodes.id);

it("审计写入失败时回滚节点变更，补偿新对象且不投递索引", async () => {
	const guarded = createScopedFileSpace(deps, {
		rootId,
		async onMutation() {
			throw new Error("审计写入失败");
		},
	});
	const before = await nodes();
	await expect(
		guarded.commitFile({
			name: "未提交.txt",
			parentId: rootId,
			actorId: owner,
			source: { kind: "bytes", content: Buffer.from("测试") },
		}),
	).rejects.toThrow("审计写入失败");
	expect(await nodes()).toEqual(before);
	expect(storage.listKeys(connectionId)).toHaveLength(0);
	expect(queue.jobs).toEqual([]);
});

it("存储异常只返回通用提示，不向客户端泄露内部地址或正文", async () => {
	const failure = vi.spyOn(storage, "adapterFor").mockImplementationOnce(() => {
		throw new Error("private.storage.internal:9000/secret-bucket");
	});
	try {
		const reply = await call("write_text_file", {
			path: "文档.txt",
			content: "保密正文",
		});
		expect(reply).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("稍后重试") }],
		});
		expect(JSON.stringify(reply)).not.toMatch(
			/private\.storage|secret-bucket|保密正文/,
		);
		expect(await logs()).toHaveLength(0);
	} finally {
		failure.mockRestore();
	}
});

it("在绑定目录内新建文件夹，记录签发方与凭据标识", async () => {
	const folder = await success("create_folder", { path: "资料" });
	expect(folder.path).toBe("资料");
	expect(await nodes()).toContainEqual(
		expect.objectContaining({
			id: folder.id,
			parentId: rootId,
			type: "folder",
			name: "资料",
		}),
	);
	expect(await logs()).toMatchObject([
		{
			actorName: owner,
			action: "mcp.create_folder",
			resourceType: "node",
			resourceId: folder.id,
			metadata: { source: "mcp", credentialId },
		},
	]);
	expect(JSON.stringify(await logs())).not.toContain(token);
});

async function rejected(
	name: string,
	args: Record<string, unknown>,
	message: RegExp,
) {
	expect(await call(name, args), name).toMatchObject({
		isError: true,
		content: [{ type: "text", text: expect.stringMatching(message) }],
	});
}

async function content(id: string) {
	const [placement] = await db
		.select()
		.from(objectPlacements)
		.where(eq(objectPlacements.nodeId, id));
	if (!placement) throw new Error("缺少对象放置");
	return storage.readObject(connectionId, placement.objectKey)?.toString();
}

it("按 UTF-8 字节数接收恰好 1 MB 的文本，多一个字节拒绝且不写入对象", async () => {
	const text = `${"云".repeat(349525)}a`;
	const file = await success("write_text_file", {
		path: "上限.txt",
		content: text,
	});
	expect(file).toMatchObject({ path: "上限.txt", size: 1048576 });
	expect(await content(file.id)).toBe(text);
	await rejected(
		"write_text_file",
		{ path: "超限.txt", content: `${text}a` },
		/1 MB/,
	);
	expect(storage.listKeys(connectionId)).toHaveLength(1);
	expect(await logs()).toHaveLength(1);
});

it("同名默认保留原稿，keepBoth 自动改名，overwrite 使旧节点可从回收站恢复", async () => {
	const args = { path: "笔记.md", content: "原稿" };
	const original = await success("write_text_file", args);
	await rejected("write_text_file", { ...args, content: "改写" }, /同名/);
	expect(await content(original.id)).toBe("原稿");
	expect(await nodes()).toHaveLength(2);
	const extra = await success("write_text_file", {
		...args,
		content: "第二份",
		conflict: "keepBoth",
	});
	expect(extra.path).toBe("笔记 (1).md");
	const next = await success("write_text_file", {
		...args,
		content: "新稿",
		conflict: "overwrite",
	});
	expect(next.id).not.toBe(original.id);
	expect(await content(next.id)).toBe("新稿");
	expect(await content(original.id)).toBe("原稿");
	expect(await content(extra.id)).toBe("第二份");
	expect(await nodes()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ id: original.id, deletedAt: expect.any(Date) }),
			expect.objectContaining({ id: extra.id, deletedAt: null }),
			expect.objectContaining({ id: next.id, deletedAt: null }),
		]),
	);
	expect(await logs()).toHaveLength(3);
});

it("按路径和标识整理文件，复制后软删副本，六种审计均归属签发方", async () => {
	const folder = await success("create_folder", { path: "资料" });
	const file = await success("write_text_file", {
		path: "草稿.md",
		content: "正文",
	});
	expect(
		await success("rename_node", { nodeId: file.id, newName: "正式.md" }),
	).toMatchObject({ id: file.id, path: "正式.md" });
	expect(
		await success("move_node", { path: "正式.md", targetParentId: folder.id }),
	).toMatchObject({ id: file.id, path: "资料/正式.md" });
	const copy = await success("copy_node", {
		path: "资料/正式.md",
		targetParentPath: "",
	});
	expect(copy.path).toBe("正式.md");
	expect(copy.id).not.toBe(file.id);
	await success("delete_node", { nodeId: copy.id });
	expect(await content(copy.id)).toBe("正文");
	expect(await nodes()).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				id: copy.id,
				deletedAt: expect.any(Date),
				trashBatchId: expect.any(String),
				updatedById: owner,
			}),
			expect.objectContaining({
				id: file.id,
				parentId: folder.id,
				deletedAt: null,
				name: "正式.md",
				updatedById: owner,
			}),
		]),
	);
	const records = await logs();
	expect(records).toHaveLength(6);
	for (const [tool, id] of Object.entries({
		create_folder: folder.id,
		write_text_file: file.id,
		rename_node: file.id,
		move_node: file.id,
		copy_node: copy.id,
		delete_node: copy.id,
	})) {
		expect(records).toContainEqual(
			expect.objectContaining({
				actorId: owner,
				actorName: owner,
				action: `mcp.${tool}`,
				resourceType: "node",
				resourceId: id,
				metadata: expect.objectContaining({ source: "mcp", credentialId }),
			}),
		);
	}
	expect(JSON.stringify(records)).not.toContain(token);
	expect(JSON.stringify(records)).not.toContain("正文");
});

const writes = {
	write_text_file: { path: "新增.txt", content: "文本" },
	create_folder: { path: "新增" },
	rename_node: { path: "原目录", newName: "改名" },
	move_node: { path: "原目录", targetParentPath: "目标" },
	copy_node: { path: "原目录", targetParentPath: "目标" },
	delete_node: { path: "原目录" },
};

async function readOnly() {
	await db
		.update(mcpCredentials)
		.set({ permission: "read" })
		.where(eq(mcpCredentials.id, credentialId));
}

it("读写凭据可发现六个写工具，只读凭据看不到任何写工具", async () => {
	const list = async () =>
		(await client.listTools()).tools.map((tool) => tool.name);
	expect(await list()).toEqual(expect.arrayContaining(Object.keys(writes)));
	await readOnly();
	const visible = await list();
	for (const name of Object.keys(writes)) expect(visible).not.toContain(name);
});

it.each(["只读凭据", "同步只读窗口"])(
	"%s 直接调用六个写工具均明确拒绝，文件空间与审计不变",
	async (mode) => {
		for (const name of ["原目录", "目标"])
			await space.createFolder({ name, parentId: rootId, actorId: owner });
		const before = await nodes();
		if (mode === "只读凭据") await readOnly();
		else
			await db.insert(syncTasks).values({
				id: owner,
				sourceConnectionId: connectionId,
				targetConnectionId: connectionId,
				status: "queued",
			});
		for (const [tool, args] of Object.entries(writes)) {
			await rejected(
				tool,
				args,
				mode === "只读凭据" ? /凭据.*只读/ : /同步.*只读/,
			);
		}
		expect(await nodes()).toEqual(before);
		expect(storage.listKeys(connectionId)).toHaveLength(0);
		expect(await logs()).toHaveLength(0);
	},
);

it("写入、覆盖及复制按新增物理字节校验配额，目录递归累计且排除回收站", async () => {
	const dir = await success("create_folder", { path: "目录" });
	await success("create_folder", { path: "目录/下层" });
	const one = await success("write_text_file", {
		path: "目录/a.md",
		content: "云",
	});
	await success("write_text_file", { path: "目录/下层/b.md", content: "盘" });
	await success("write_text_file", { path: "目录/删除.md", content: "回收站" });
	await success("delete_node", { path: "目录/删除.md" });
	const connection = await getDefaultConnection(db);
	if (!connection) throw new Error("缺少默认连接");
	const used = await getConnectionUsage(db, connectionId);
	const quota = (quotaBytes: number | null) =>
		db
			.update(storageConnections)
			.set({ quotaBytes })
			.where(eq(storageConnections.id, connectionId));
	const before = await nodes();
	const objects = storage.listKeys(connectionId);
	try {
		await quota(used + 2);
		await rejected(
			"write_text_file",
			{ path: "新增.md", content: "云" },
			/空间不足/,
		);
		await rejected(
			"write_text_file",
			{ path: "目录/a.md", content: "盘", conflict: "overwrite" },
			/空间不足/,
		);
		await rejected(
			"copy_node",
			{ nodeId: one.id, targetParentPath: "" },
			/空间不足/,
		);
		await quota(used + 5);
		const args = { nodeId: dir.id, targetParentPath: "" };
		await rejected("copy_node", args, /空间不足/);
		expect(await nodes()).toEqual(before);
		expect(storage.listKeys(connectionId)).toEqual(objects);
		expect(await logs()).toHaveLength(6);
		await quota(used + 6);
		const copy = await success("copy_node", args);
		expect(copy.path).toBe("目录 (1)");
		expect(await getConnectionUsage(db, connectionId)).toBe(used + 6);
	} finally {
		await quota(connection.quotaBytes);
	}
});

it("复制目录时按最大单文件校验上传上限，按总字节校验容量", async () => {
	await success("create_folder", { path: "文档" });
	for (const name of ["甲", "乙"])
		await success("write_text_file", {
			path: `文档/${name}.txt`,
			content: "云",
		});
	const original = await getQuotaSettings(db);
	const args = { path: "文档", targetParentPath: "" };
	try {
		await saveQuotaSettings(db, { maxFileSizeBytes: 2 });
		await rejected("copy_node", args, /文件大小超过/);
		await saveQuotaSettings(db, { maxFileSizeBytes: 3 });
		expect(await success("copy_node", args)).toMatchObject({
			path: "文档 (1)",
		});
	} finally {
		await saveQuotaSettings(db, original);
	}
});

it("通过空路径或标识都不能重命名、移动或删除绑定根目录", async () => {
	const before = await nodes();
	for (const source of [{ nodeId: rootId }, { path: "" }]) {
		await rejected("rename_node", { ...source, newName: "改名" }, /沙箱根/);
		await rejected("move_node", { ...source, targetParentPath: "" }, /沙箱根/);
		await rejected("delete_node", source, /沙箱根/);
	}
	expect(await nodes()).toEqual(before);
	expect(await logs()).toHaveLength(0);
});

it("所有源与目标排除穿越、外部标识和回收站，拒绝混传路径与标识", async () => {
	const outside = await space.createFolder({
		name: crypto.randomUUID(),
		actorId: owner,
	});
	const inside = await space.createFolder({
		name: "资料",
		parentId: rootId,
		actorId: owner,
	});
	const trash = await space.createFolder({
		name: "已删",
		parentId: rootId,
		actorId: owner,
	});
	await space.moveToTrash({ nodeIds: [trash.id] });
	const before = await nodes();
	for (const path of [
		"/越界",
		"../越界",
		"资料/../越界",
		"已删/越界",
		"资料\\越界",
		"资料//越界",
	]) {
		await rejected(
			"write_text_file",
			{ path, content: "文本" },
			/路径|名称|授权范围/,
		);
		await rejected("create_folder", { path }, /路径|名称|授权范围/);
	}
	for (const nodeId of [outside.id, trash.id]) {
		await rejected("rename_node", { nodeId, newName: "改名" }, /授权范围/);
		await rejected("delete_node", { nodeId }, /授权范围/);
		for (const tool of ["move_node", "copy_node"]) {
			await rejected(tool, { nodeId, targetParentPath: "" }, /授权范围/);
			await rejected(
				tool,
				{ nodeId: inside.id, targetParentId: nodeId },
				/授权范围/,
			);
			await rejected(
				tool,
				{ path: "资料", targetParentId: nodeId, targetParentPath: "" },
				/只能提供一个/,
			);
		}
	}
	for (const tool of ["move_node", "copy_node"]) {
		await rejected(tool, { path: "资料", targetParentPath: ".." }, /名称/);
		await rejected(tool, { path: "..", targetParentPath: "" }, /名称/);
	}
	await rejected("rename_node", { path: "资料", newName: "../逃逸" }, /名称/);
	await rejected(
		"delete_node",
		{ path: "资料", nodeId: outside.id },
		/只能提供一个/,
	);
	expect(await nodes()).toEqual(before);
	expect(await logs()).toHaveLength(0);
});

it("全空间凭据以文件空间根为起点", async () => {
	await db
		.update(mcpCredentials)
		.set({ scopedToRoot: false, rootNodeId: null })
		.where(eq(mcpCredentials.id, credentialId));
	const name = crypto.randomUUID();
	const folder = await success("create_folder", { path: name });
	expect(await nodes()).toContainEqual(
		expect.objectContaining({ id: folder.id, parentId: null }),
	);
	expect(
		await success("write_text_file", {
			path: `${name}/记录.md`,
			content: "记录",
		}),
	).toMatchObject({ path: `${name}/记录.md` });
});

it("新写入和复制分别按节点入队，队列故障不回滚写入及审计", async () => {
	const [original] = await db
		.select()
		.from(appSettings)
		.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
	const ai = createAiModule({
		db,
		encryptionKey: env.STORAGE_ENCRYPTION_KEY,
		now: () => new Date(),
	});
	const model = {
		baseUrl: "https://model.example/v1",
		apiKey: "test-key",
		model: "test",
		timeoutMs: 30000,
	};
	try {
		await ai.updateConfig({
			enabled: true,
			chat: model,
			embedding: { ...model, dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS },
			retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
		});
		const file = await success("write_text_file", {
			path: "笔记.md",
			content: "笔记",
		});
		const copy = await success("copy_node", {
			nodeId: file.id,
			targetParentPath: "",
		});
		expect(queue.jobs).toMatchObject([
			{ name: "ai.index", payload: { nodeId: file.id } },
			{ name: "ai.index", payload: { nodeId: copy.id } },
		]);
		queue.failNext();
		const pending = await success("write_text_file", {
			path: "未索引.md",
			content: "文档",
		});
		expect(await content(pending.id)).toBe("文档");
		expect(
			await db
				.select()
				.from(aiDocumentIndexes)
				.where(eq(aiDocumentIndexes.nodeId, pending.id)),
		).toMatchObject([{ status: "failed" }]);
		expect(await logs()).toHaveLength(3);
	} finally {
		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
		if (original) await db.insert(appSettings).values(original);
	}
});

it("只读凭据在参数解析前拒绝写调用，其他请求由原协议继续处理", async () => {
	await readOnly();
	await rejected("write_text_file", { permission: "readWrite" }, /凭据.*只读/);
	await rejected("unknown_tool", {}, /not found/);
	await client.ping();
	expect(await nodes()).toHaveLength(1);
	expect(await logs()).toHaveLength(0);
});

it.each([
	"写入时移出目标祖先",
	"写入时删除授权根",
	"复制时移出源目录",
	"复制时移出子文件",
	"复制时移出目标祖先",
])("%s，拒绝提交并清理新对象", async (change) => {
	const source = await success("create_folder", { path: "原目录" });
	const file = await success("write_text_file", {
		path: "原目录/正文.md",
		content: "保留原文",
	});
	const target = await success("create_folder", { path: "目标" });
	await success("create_folder", { path: "目标/下层" });
	const connection = await getDefaultConnection(db);
	if (!connection) throw new Error("缺少默认连接");
	const adapter = storage.adapterFor(connection);
	const keys = storage.listKeys(connection.id);
	const jobs = [...queue.jobs];
	const records = await logs();

	// 在对象已落盘、元数据尚未提交时，用另一个 FileSpace 完成并发操作。
	let changed = false;
	async function changeScope() {
		if (change === "写入时删除授权根") {
			await space.moveToTrash({ nodeIds: [rootId] });
		} else {
			const id =
				change === "复制时移出源目录"
					? source.id
					: change === "复制时移出子文件"
						? file.id
						: target.id;
			await space.move({ nodeIds: [id], targetParentId: null });
		}
		changed = true;
	}
	const put = adapter.putObject.bind(adapter);
	const copy = adapter.copyObject.bind(adapter);
	adapter.putObject = async (...args) => {
		const result = await put(...args);
		await changeScope();
		return result;
	};
	adapter.copyObject = async (...args) => {
		await copy(...args);
		await changeScope();
	};
	const spy = vi.spyOn(storage, "adapterFor").mockReturnValue(adapter);
	try {
		if (change.startsWith("写入")) {
			await rejected(
				"write_text_file",
				{
					path: "目标/下层/新增.md",
					content: "新正文",
				},
				/授权范围/,
			);
		} else {
			await rejected(
				"copy_node",
				{
					nodeId: source.id,
					targetParentPath: "目标/下层",
				},
				/授权范围/,
			);
		}
		expect(changed).toBe(true);
		expect(await nodes()).toHaveLength(5);
		expect(storage.listKeys(connection.id)).toEqual(keys);
		expect(await content(file.id)).toBe("保留原文");
		expect(queue.jobs).toEqual(jobs);
		expect(await logs()).toHaveLength(records.length);
	} finally {
		spy.mockRestore();
	}
});

it("受控入口运行时仅提供六个写方法，全空间授权也不能使用回收站管理操作", () => {
	for (const root of [rootId, null]) {
		const guarded = createScopedFileSpace(deps, {
			rootId: root,
			async onMutation() {},
		});
		expect(Object.keys(guarded).sort()).toEqual([
			"commitFile",
			"copy",
			"createFolder",
			"move",
			"moveToTrash",
			"rename",
		]);
	}
});

it("复制多放置文件按实际选中的对象校验配额，超限时不接触存储", async () => {
	const file = await success("write_text_file", {
		path: "资料.txt",
		content: "云",
	});
	const connection = await getDefaultConnection(db);
	if (!connection) throw new Error("缺少默认连接");
	const replica = crypto.randomUUID();
	const used = await getConnectionUsage(db, connection.id);
	const setQuota = (quotaBytes: number | null) =>
		db
			.update(storageConnections)
			.set({ quotaBytes })
			.where(eq(storageConnections.id, connection.id));
	await db
		.insert(storageConnections)
		.values({ id: replica, name: replica, type: "local" });
	try {
		// 另一连接保存的副本大小不一致。计划应只选择目标连接上实际复制的 3 字节。
		await db.insert(objectPlacements).values({
			id: replica,
			nodeId: file.id,
			connectionId: replica,
			objectKey: "replica",
			size: 30,
		});
		const args = { nodeId: file.id, targetParentPath: "" };
		await setQuota(used + 2);
		const adapter = vi.spyOn(storage, "adapterFor");
		try {
			await rejected("copy_node", args, /空间不足/);
			expect(adapter).not.toHaveBeenCalled();
		} finally {
			adapter.mockRestore();
		}
		await setQuota(used + 3);
		const copy = await success("copy_node", args);
		expect(await content(copy.id)).toBe("云");
		expect(await getConnectionUsage(db, connection.id)).toBe(used + 3);
	} finally {
		await setQuota(connection.quotaBytes);
		await db.delete(objectPlacements).where(eq(objectPlacements.id, replica));
		await db
			.delete(storageConnections)
			.where(eq(storageConnections.id, replica));
	}
});
