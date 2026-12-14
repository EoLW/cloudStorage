import type { DriveNodeRow } from "@cloudstorage/db";

import { hrefFor } from "./paths";

export type PropfindRow = {
	node: DriveNodeRow | null;
	hrefSegments: string[];
};

export function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

function rfc1123(date: Date): string {
	return date.toUTCString();
}

/**
 * PROPFIND 响应 XML：固定属性集合与顺序、命名空间 D=DAV:、忽略请求属性集。
 * 根行由 node=null 表示；集合 href 以斜杠结尾。
 */
export function buildPropfindResponse(
	rows: PropfindRow[],
	forwardedPrefix = "",
): string {
	const responses = rows
		.map(({ node, hrefSegments }) => {
			const isFolder = !node || node.type === "folder";
			const displayName = node?.name ?? "云端文件";
			const size = node ? Number(node.size) : 0;
			const mime =
				node?.mimeType ??
				(isFolder ? "httpd/unix-directory" : "application/octet-stream");
			const etag = node
				? `"${node.checksum ?? `${node.id}-${size}`}"`
				: `"root"`;
			const modified = node ? rfc1123(node.updatedAt) : rfc1123(new Date());
			return [
				"<D:response>",
				`<D:href>${escapeXml(hrefFor(hrefSegments, isFolder, forwardedPrefix))}</D:href>`,
				"<D:propstat><D:prop>",
				`<D:displayname>${escapeXml(displayName)}</D:displayname>`,
				`<D:resourcetype>${isFolder ? "<D:collection/>" : ""}</D:resourcetype>`,
				`<D:getcontentlength>${size}</D:getcontentlength>`,
				`<D:getcontenttype>${escapeXml(mime)}</D:getcontenttype>`,
				`<D:getlastmodified>${modified}</D:getlastmodified>`,
				`<D:getetag>${escapeXml(etag)}</D:getetag>`,
				"<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>",
				"</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>",
				"</D:response>",
			].join("");
		})
		.join("");
	return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses}</D:multistatus>`;
}

/** LOCK 响应 XML 的 lockdiscovery 模板；lockroot 对非根集合不补尾斜杠。 */
export function buildLockResponse(
	segments: string[],
	token: string,
	timeoutSeconds: number,
	forwardedPrefix = "",
): string {
	const href = hrefFor(segments, false, forwardedPrefix);
	return `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>infinity</D:depth><D:timeout>Second-${timeoutSeconds}</D:timeout><D:locktoken><D:href>${escapeXml(token)}</D:href></D:locktoken><D:lockroot><D:href>${escapeXml(href)}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>`;
}
