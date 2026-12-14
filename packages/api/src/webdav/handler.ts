import { getChildren } from "@cloudstorage/api/lib/nodes";

import {
	hasInvalidWebdavSegments,
	parseSegments,
	resolveForwardedPrefix,
} from "./paths";
import type { WebdavProtocolDeps, WebdavRequestContext } from "./ports";
import { resolvePath } from "./resolve";
import { buildPropfindResponse, type PropfindRow } from "./xml";

const TEXT_CONTENT_TYPE = "text/plain; charset=UTF-8";

/** 与 Hono c.text 的输出保持逐字节一致（Content-Type 含空格、UTF-8 大写）。 */
function textResponse(body: string, status: number): Response {
	return new Response(body, {
		status,
		headers: { "Content-Type": TEXT_CONTENT_TYPE },
	});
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

		return textResponse("不支持的 WebDAV 方法", 405);
	};
}
