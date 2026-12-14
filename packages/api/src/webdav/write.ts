import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";

import type { FileSpace } from "@cloudstorage/api/file-space";
import {
	extensionOf,
	guessMimeType,
	normalizeNameKey,
	validateNodeName,
} from "@cloudstorage/api/lib/names";
import {
	assertUploadAllowed,
	getDefaultConnection,
} from "@cloudstorage/api/lib/nodes";
import { generateObjectKey } from "@cloudstorage/storage";

import { mapOrpcErrorToResponse, textResponse } from "./errors";
import { checkWriteLock } from "./lock";
import { hrefFor, parseDestinationSegments } from "./paths";
import type { WebdavProtocolDeps, WebdavRequestContext } from "./ports";
import { parentForSegments, resolvePath } from "./resolve";

const READ_ONLY = "文件空间正在同步，暂时处于只读状态";
const LOCK_STORE_MISSING = "Redis 不可用，无法安全执行 WebDAV 写操作";
const LOCK_CHECK_FAILED = "Redis 不可用，无法校验 WebDAV 锁";
const LOCKED = "资源已被锁定";

const WRITE_METHODS = new Set(["MKCOL", "PUT", "DELETE", "COPY", "MOVE"]);

/** 方法是否属于五个写方法；方法名已由入口规范化为大写。 */
export function isWebdavWriteMethod(method: string): boolean {
	return WRITE_METHODS.has(method);
}

type WriteInput = {
	request: Request;
	context: WebdavRequestContext;
	segments: string[];
	method: string;
	forwardedPrefix: string;
	fileSpace: FileSpace;
	deps: WebdavProtocolDeps;
};

function actorOf(context: WebdavRequestContext) {
	return {
		actorId: context.user?.id ?? null,
		actorName: context.user?.name ?? null,
	};
}

/**
 * 五个写方法（MKCOL/PUT/DELETE/COPY/MOVE）的公共编排：
 * 只读窗口 403 → 锁存储 500 → 锁 423 → 各方法业务校验与写入（异常走错误映射）。
 * 文件空间事务与写语义（覆盖进回收站、软删、移动/复制）全部委托 FileSpace。
 */
export async function handleWebdavWrite(input: {
	request: Request;
	context: WebdavRequestContext;
	segments: string[];
	method: string;
	forwardedPrefix: string;
	deps: WebdavProtocolDeps;
}): Promise<Response> {
	const { request, context, segments, method, forwardedPrefix, deps } = input;
	const fileSpace = deps.createFileSpace(context);
	if (!(await fileSpace.isWritable())) {
		return textResponse(READ_ONLY, 403);
	}

	const gate = await checkWriteLock(deps.lockStore, segments, {
		ifHeader: request.headers.get("if") ?? undefined,
		lockToken: request.headers.get("lock-token") ?? undefined,
	});
	if (gate.status === "unavailable") {
		return textResponse(
			gate.cause === "store-missing" ? LOCK_STORE_MISSING : LOCK_CHECK_FAILED,
			500,
		);
	}
	if (gate.status === "locked") return textResponse(LOCKED, 423);

	const writeInput: WriteInput = {
		request,
		context,
		segments,
		method,
		forwardedPrefix,
		fileSpace,
		deps,
	};
	try {
		switch (method) {
			case "MKCOL":
				return await handleMkcol(writeInput);
			case "PUT":
				return await handlePut(writeInput);
			case "DELETE":
				return await handleDelete(writeInput);
			case "COPY":
			case "MOVE":
				return await handleCopyOrMove(writeInput);
			default:
				return textResponse("不支持的 WebDAV 方法", 405);
		}
	} catch (error) {
		return mapOrpcErrorToResponse(error);
	}
}

async function handleMkcol(input: WriteInput): Promise<Response> {
	const { context, segments, method, fileSpace, deps } = input;
	const { parent, name, existing } = await parentForSegments(context, segments);
	if (!name) return textResponse("缺少文件夹名称", 400);
	if (existing) return textResponse("资源已存在", 405);
	if (segments.length > 1 && !parent) return textResponse("父目录不存在", 409);
	const created = await fileSpace.createFolder({
		parentId: parent?.id ?? null,
		name,
		...actorOf(context),
	});
	await deps.audit(context, {
		action: "webdav.write",
		resourceType: "node",
		resourceId: created.id,
		metadata: { method, path: hrefFor(segments), name: created.name },
	});
	return new Response(null, { status: 201 });
}

async function handlePut(input: WriteInput): Promise<Response> {
	const { request, context, segments, method, fileSpace, deps } = input;
	const { parent, name, existing } = await parentForSegments(context, segments);
	if (!name) return textResponse("缺少文件名", 400);
	if (existing?.type === "folder") return textResponse("目标是一个文件夹", 405);
	if (segments.length > 1 && !parent) return textResponse("父目录不存在", 409);

	const ifMatch = request.headers.get("if-match") ?? undefined;
	const ifNoneMatch = request.headers.get("if-none-match") ?? undefined;
	if (ifNoneMatch === "*" && existing) return textResponse("目标已存在", 412);
	if (ifMatch) {
		if (!existing) return textResponse("目标不存在", 412);
		const currentEtag = `"${existing.checksum ?? `${existing.id}-${existing.size}`}"`;
		if (ifMatch !== "*" && ifMatch !== currentEtag) {
			return textResponse("版本已变化，请刷新后重试", 412);
		}
	}

	validateNodeName(name);
	const contentLength = Number(request.headers.get("content-length") ?? 0);
	const body = request.body;
	if (!body) return textResponse("缺少请求体", 400);
	const connection = await getDefaultConnection(context.db);
	if (!connection) return textResponse("尚未配置默认存储连接", 500);
	await assertUploadAllowed(context.db, {
		connectionId: connection.id,
		size: contentLength,
	});

	// 保持既有流式写入：边写边统计字节与 SHA-256，绝不改走 commitFile 的 bytes 分支。
	const adapter = context.storage.adapterFor(connection);
	const objectKey = generateObjectKey(extensionOf(name));
	const hash = createHash("sha256");
	let written = 0;
	const meter = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			written += chunk.length;
			hash.update(chunk);
			callback(null, chunk);
		},
	});
	try {
		await adapter.putObject(
			objectKey,
			Readable.fromWeb(body as never).pipe(meter),
			{
				contentType: guessMimeType(name),
				contentLength: contentLength > 0 ? contentLength : null,
			},
		);
	} catch (error) {
		await adapter.deleteObject(objectKey).catch(() => undefined);
		return textResponse(`写入对象失败：${(error as Error).message}`, 500);
	}

	const finalSize = contentLength > 0 ? contentLength : written;
	const checksum = hash.digest("hex");
	const committed = await fileSpace.commitFile({
		parentId: parent?.id ?? null,
		name,
		mimeType: guessMimeType(name),
		conflict: "overwrite",
		source: {
			kind: "object",
			connectionId: connection.id,
			objectKey,
			size: finalSize,
			checksum,
		},
		...actorOf(context),
	});
	if (committed.skipped) return textResponse("文件保存失败", 500);
	await deps.audit(context, {
		action: "webdav.write",
		resourceType: "node",
		resourceId: committed.node.id,
		metadata: { method, path: hrefFor(segments), size: finalSize },
	});
	return new Response(null, { status: existing ? 204 : 201 });
}

async function handleDelete(input: WriteInput): Promise<Response> {
	const { context, segments, method, fileSpace, deps } = input;
	const { node } = await resolvePath(context, segments);
	if (!node) return textResponse("资源不存在", 404);
	await fileSpace.moveToTrash({
		nodeIds: [node.id],
		...actorOf(context),
	});
	await deps.audit(context, {
		action: "webdav.write",
		resourceType: "node",
		resourceId: node.id,
		metadata: { method, path: hrefFor(segments), name: node.name },
	});
	return new Response(null, { status: 204 });
}

async function handleCopyOrMove(input: WriteInput): Promise<Response> {
	const {
		request,
		context,
		segments,
		method,
		forwardedPrefix,
		fileSpace,
		deps,
	} = input;

	const destinationHeader = request.headers.get("destination");
	if (!destinationHeader) return textResponse("缺少 Destination", 400);
	let destinationSegments: string[];
	try {
		const url = new URL(destinationHeader, request.url);
		const parsed = parseDestinationSegments(url.pathname, forwardedPrefix);
		if (!parsed) return textResponse("Destination 不在 WebDAV 根下", 400);
		destinationSegments = parsed;
	} catch {
		return textResponse("Destination 不合法", 400);
	}
	if (!destinationSegments.length)
		return textResponse("Destination 不合法", 400);

	const { node: source } = await resolvePath(context, segments);
	if (!source) return textResponse("资源不存在", 404);
	const destination = await parentForSegments(context, destinationSegments);
	if (!destination.name) return textResponse("Destination 不合法", 400);
	if (destinationSegments.length > 1 && !destination.parent) {
		return textResponse("目标父目录不存在", 409);
	}
	const overwrite =
		(request.headers.get("overwrite") ?? "T").toUpperCase() !== "F";
	if (destination.existing && !overwrite) {
		return textResponse("目标已存在", 412);
	}

	if (method === "MOVE") {
		const samePrefix =
			destinationSegments.length >= segments.length &&
			segments.every(
				(segment, index) =>
					normalizeNameKey(segment) ===
					normalizeNameKey(destinationSegments[index] ?? ""),
			);
		if (samePrefix) {
			if (destinationSegments.length === segments.length) {
				return textResponse("源路径与目标路径相同", 403);
			}
			return textResponse("不能把文件夹移动到自身子目录中", 409);
		}
		const moved = await fileSpace.move({
			nodeIds: [source.id],
			targetParentId: destination.parent?.id ?? null,
			newName: destination.name,
			overwrite,
			...actorOf(context),
		});
		await deps.audit(context, {
			action: "webdav.write",
			resourceType: "node",
			resourceId: moved.moved[0]?.id ?? source.id,
			metadata: {
				method,
				from: hrefFor(segments),
				to: hrefFor(destinationSegments),
			},
		});
		return new Response(null, { status: destination.existing ? 204 : 201 });
	}

	const copied = await fileSpace.copy({
		nodeIds: [source.id],
		targetParentId: destination.parent?.id ?? null,
		newName: destination.name,
		conflict: overwrite ? "overwrite" : "fail",
		...actorOf(context),
	});
	await deps.audit(context, {
		action: "webdav.write",
		resourceType: "node",
		resourceId: copied.copied[0]?.id ?? source.id,
		metadata: {
			method,
			from: hrefFor(segments),
			to: hrefFor(destinationSegments),
		},
	});
	return new Response(null, { status: destination.existing ? 204 : 201 });
}
