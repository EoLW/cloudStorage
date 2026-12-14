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

import { resolveDestination } from "./destination";
import { mapOrpcErrorToResponse, textResponse } from "./errors";
import {
	checkWriteLock,
	LOCKED_MESSAGE,
	type WriteLockGateResult,
} from "./lock";
import { hrefFor } from "./paths";
import type { WebdavProtocolDeps, WebdavRequestContext } from "./ports";
import { parentForSegments, resolvePath } from "./resolve";

const READ_ONLY = "文件空间正在同步，暂时处于只读状态";
const LOCK_STORE_MISSING = "Redis 不可用，无法安全执行 WebDAV 写操作";
const LOCK_CHECK_FAILED = "Redis 不可用，无法校验 WebDAV 锁";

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
 * 写锁门结果到拒绝响应的统一映射：公共写门与 COPY/MOVE 目标锁门共用，
 * 统一「锁存储缺失 500 / 读取异常 500 / 命中锁 423」的文案与状态码；ok 返回 null。
 */
function lockGateResponse(gate: WriteLockGateResult): Response | null {
	if (gate.status === "unavailable") {
		return textResponse(
			gate.cause === "store-missing" ? LOCK_STORE_MISSING : LOCK_CHECK_FAILED,
			500,
		);
	}
	if (gate.status === "locked") return textResponse(LOCKED_MESSAGE, 423);
	return null;
}

/** 写成功后记录 webdav.write 审计：五个写方法共用同一动作名、资源类型与调用时机。 */
async function recordWebdavWrite(
	context: WebdavRequestContext,
	deps: WebdavProtocolDeps,
	resourceId: string,
	metadata: Record<string, unknown>,
): Promise<void> {
	await deps.audit(context, {
		action: "webdav.write",
		resourceType: "node",
		resourceId,
		metadata,
	});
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
	const gateResponse = lockGateResponse(gate);
	if (gateResponse) return gateResponse;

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
	await recordWebdavWrite(context, deps, created.id, {
		method,
		path: hrefFor(segments),
		name: created.name,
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
	await recordWebdavWrite(context, deps, committed.node.id, {
		method,
		path: hrefFor(segments),
		size: finalSize,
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
	await recordWebdavWrite(context, deps, node.id, {
		method,
		path: hrefFor(segments),
		name: node.name,
	});
	return new Response(null, { status: 204 });
}

/**
 * COPY/MOVE 写前顺序（评审修复后固定，无锁场景下结果与迁移前一致）：
 * 公共写门（只读 403 → 锁存储 500 → 源锁 423，在 handleWebdavWrite）
 * → Destination 缺失/URL/协议/主机/路径/段校验 400
 * → 源路径解析 404
 * → 目标父目录/名称校验 409/400
 * → Overwrite F 且目标已存在 412
 * → 目标锁检查（锁存储 500 / 目标祖先链 423；传入请求的 If 与 Lock-Token，与源锁门一致）
 * → MOVE 自身 403 / 进自身子树 409
 * → fileSpace.copy/move。
 * 语义：目标被锁且默认 Overwrite（T）时无论目标是否存在、祖先锁（含根）均 423；
 * 目标已存在 + Overwrite F 先报前置条件失败 412（即使被锁也不写）；
 * Overwrite F 且目标不存在但祖先被锁时仍 423；带有效 If/Lock-Token 放行。
 */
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

	const destinationResolution = resolveDestination(
		request.headers.get("destination"),
		request,
		forwardedPrefix,
	);
	if (destinationResolution.status !== "ok") {
		switch (destinationResolution.status) {
			case "missing":
				return textResponse("缺少 Destination", 400);
			case "outside-root":
				return textResponse("Destination 不在 WebDAV 根下", 400);
			default:
				return textResponse("Destination 不合法", 400);
		}
	}
	const destinationSegments = destinationResolution.segments;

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

	// 目标路径锁检查：与源路径公共锁门同源（祖先链含自身与根、If 与 Lock-Token 子串匹配令牌），
	// 但目标被锁绝不静默放行；锁存储缺失/异常沿用既有 500 文案。
	// 位于源/目标业务校验与 Overwrite 412 之后：目标已存在且 Overwrite F 时先报 412、不写。
	const targetGate = await checkWriteLock(deps.lockStore, destinationSegments, {
		ifHeader: request.headers.get("if") ?? undefined,
		lockToken: request.headers.get("lock-token") ?? undefined,
	});
	const targetGateResponse = lockGateResponse(targetGate);
	if (targetGateResponse) return targetGateResponse;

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
		await recordWebdavWrite(context, deps, moved.moved[0]?.id ?? source.id, {
			method,
			from: hrefFor(segments),
			to: hrefFor(destinationSegments),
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
	await recordWebdavWrite(context, deps, copied.copied[0]?.id ?? source.id, {
		method,
		from: hrefFor(segments),
		to: hrefFor(destinationSegments),
	});
	return new Response(null, { status: destination.existing ? 204 : 201 });
}
