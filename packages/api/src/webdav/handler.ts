import { getChildren } from "@cloudstorage/api/lib/nodes";

import { textResponse } from "./errors";
import { checkLock, LOCKED_MESSAGE, lockKey } from "./lock";
import {
	hasInvalidWebdavSegments,
	parseSegments,
	resolveForwardedPrefix,
} from "./paths";
import type { WebdavProtocolDeps, WebdavRequestContext } from "./ports";
import { resolvePath } from "./resolve";
import { handleWebdavWrite, isWebdavWriteMethod } from "./write";
import {
	buildLockResponse,
	buildPropfindResponse,
	type PropfindRow,
} from "./xml";

const LOCK_UNAVAILABLE = "Redis 不可用，无法提供 WebDAV 锁";
const UNLOCK_UNAVAILABLE = "Redis 不可用，无法释放 WebDAV 锁";

/** 成功取得/续期锁的响应：200 + 锁 XML + 带尖括号的 Lock-Token 头。 */
function lockSuccessResponse(
	segments: string[],
	token: string,
	timeoutSeconds: number,
	forwardedPrefix: string,
): Response {
	return new Response(
		buildLockResponse(segments, token, timeoutSeconds, forwardedPrefix),
		{
			status: 200,
			headers: {
				"Content-Type": "application/xml; charset=utf-8",
				"Lock-Token": `<${token}>`,
			},
		},
	);
}

export type WebdavProtocolHandler = (
	request: Request,
	context: WebdavRequestContext,
) => Promise<Response>;

/**
 * 创建 WebDAV 协议处理器：标准 Fetch Request 进、标准 Fetch Response 出。
 * 认证与路由注册留在接入层；本工厂只依赖注入的端口，不导入 Hono、服务容器或 Redis。
 */
export function createWebdavProtocolHandler(
	deps: WebdavProtocolDeps,
): WebdavProtocolHandler {
	return async (request, context) => {
		const forwardedPrefix = resolveForwardedPrefix(
			request.headers.get("x-forwarded-prefix"),
		);
		let segments: string[];
		try {
			segments = parseSegments(new URL(request.url).pathname);
		} catch {
			return textResponse("路径不合法", 400);
		}
		if (hasInvalidWebdavSegments(segments)) {
			return textResponse("路径不合法", 400);
		}
		const method = request.method.toUpperCase();

		if (method === "OPTIONS") {
			return new Response(null, {
				status: 200,
				headers: {
					DAV: "1, 2",
					Allow:
						"OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE, COPY, MOVE, LOCK, UNLOCK",
					"MS-Author-Via": "DAV",
				},
			});
		}

		if (method === "PROPFIND") {
			const { node } = await resolvePath(context, segments);
			if (segments.length && !node) {
				return textResponse("资源不存在", 404);
			}
			const depth = request.headers.get("depth") ?? "1";
			const rows: PropfindRow[] = [{ node, hrefSegments: segments }];
			if (depth !== "0") {
				const children = node
					? await getChildren(context.db, node.id)
					: await getChildren(context.db, null);
				if (!node || node.type === "folder") {
					for (const child of children) {
						rows.push({ node: child, hrefSegments: [...segments, child.name] });
					}
				}
			}
			return new Response(buildPropfindResponse(rows, forwardedPrefix), {
				status: 207,
				headers: {
					"Content-Type": "application/xml; charset=utf-8",
					"X-Robots-Tag": "noindex",
				},
			});
		}

		if (method === "GET" || method === "HEAD") {
			// HEAD 与 GET 走同一读取路径，只是丢弃响应体并保留全部响应头；
			// 经 Hono 时框架也会剥掉 HEAD 响应体，这里在模块边界就先做好。
			const respondForHead = (response: Response): Response =>
				method === "HEAD"
					? new Response(null, {
							status: response.status,
							headers: response.headers,
						})
					: response;

			const { node } = await resolvePath(context, segments);
			if (!node) {
				if (!segments.length) {
					return respondForHead(
						textResponse(
							"这是 WebDAV 挂载地址。浏览器无法浏览 WebDAV 目录，请使用 Finder、资源管理器或第三方客户端连接。",
							405,
						),
					);
				}
				return respondForHead(textResponse("资源不存在", 404));
			}
			if (node.type === "folder") {
				return respondForHead(textResponse("不能直接读取文件夹", 405));
			}
			try {
				const response = await deps.streamFile({
					context,
					nodeId: node.id,
					mode: "inline",
					extraHeaders: { "X-Robots-Tag": "noindex" },
					rangeHeader: request.headers.get("range") ?? undefined,
					ifNoneMatch: request.headers.get("if-none-match") ?? undefined,
				});
				return respondForHead(response);
			} catch {
				// 与迁移前一致：读取链路（placement/存储/流）的任何异常都吞成 404。
				return respondForHead(textResponse("文件内容不存在", 404));
			}
		}

		if (method === "LOCK") {
			const lockStore = deps.lockStore ?? null;
			if (!lockStore) return textResponse(LOCK_UNAVAILABLE, 500);
			const timeoutHeader = request.headers.get("timeout") ?? "";
			const seconds = Math.min(
				3600,
				Math.max(60, Number(/Second-(\d+)/.exec(timeoutHeader)?.[1] ?? 1800)),
			);
			const ifHeader = request.headers.get("if") ?? undefined;
			const ancestor = await checkLock(lockStore, segments, { ifHeader });
			if (ancestor.status === "unavailable") {
				return textResponse(LOCK_UNAVAILABLE, 500);
			}
			if (ancestor.status === "locked") {
				return textResponse(LOCKED_MESSAGE, 423);
			}
			try {
				const key = lockKey(segments);
				const existingToken = await lockStore.get(key);
				if (existingToken) {
					// 续期只认完整 token（与既有边界一致）；比较令牌后原子续期，令牌不变。
					if (!ifHeader?.includes(existingToken)) {
						return textResponse(LOCKED_MESSAGE, 423);
					}
					const renewed = await lockStore.compareAndRenew(
						key,
						existingToken,
						seconds * 1000,
					);
					// 过期边界处锁已被释放或替换：不复活旧令牌，按冲突处理。
					if (!renewed) return textResponse(LOCKED_MESSAGE, 423);
					return lockSuccessResponse(
						segments,
						existingToken,
						seconds,
						forwardedPrefix,
					);
				}
				const token = `opaquelocktoken:${crypto.randomUUID()}`;
				const acquired = await lockStore.setIfAbsent(
					key,
					token,
					seconds * 1000,
				);
				if (!acquired) return textResponse(LOCKED_MESSAGE, 423);
				return lockSuccessResponse(segments, token, seconds, forwardedPrefix);
			} catch {
				return textResponse(LOCK_UNAVAILABLE, 500);
			}
		}

		if (method === "UNLOCK") {
			const lockStore = deps.lockStore ?? null;
			if (!lockStore) return textResponse(UNLOCK_UNAVAILABLE, 500);
			const lockToken = request.headers.get("lock-token")?.replace(/[<>]/g, "");
			if (!lockToken) return textResponse("缺少 Lock-Token", 400);
			try {
				// 比较令牌后原子删除：错令牌、无锁或已过期都返回 409，且不会动到别人的锁。
				const deleted = await lockStore.compareAndDelete(
					lockKey(segments),
					lockToken,
				);
				if (!deleted) return textResponse("锁令牌不匹配", 409);
				return new Response(null, { status: 204 });
			} catch {
				return textResponse(UNLOCK_UNAVAILABLE, 500);
			}
		}

		if (isWebdavWriteMethod(method)) {
			return handleWebdavWrite({
				request,
				context,
				segments,
				method,
				forwardedPrefix,
				deps,
			});
		}

		return textResponse("不支持的 WebDAV 方法", 405);
	};
}
