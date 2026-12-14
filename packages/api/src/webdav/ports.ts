import type { Context as ApiContext } from "@cloudstorage/api/context";

/**
 * 已认证的 WebDAV 请求上下文。
 * Basic 解析、凭据/管理员加载、lastUsedAt 更新与身份上下文构造都留在接入层；
 * 协议模块只消费已认证上下文，不接触凭据表。
 */
export type WebdavRequestContext = ApiContext & {
	user: NonNullable<ApiContext["user"]>;
};

/** 流式读取文件内容的输入；字段顺序与现有 streamNodeContent 行为一一对应。 */
export type WebdavStreamFileInput = {
	context: WebdavRequestContext;
	nodeId: string;
	mode: "inline" | "attachment";
	extraHeaders?: Record<string, string>;
	rangeHeader?: string;
	ifNoneMatch?: string;
};

/**
 * 读取文件内容端口：GET/HEAD 的 Range、If-None-Match、ETag、Content-Range 与安全头
 * 由接入层实现（复用现有 streamNodeContent），协议模块不导入服务层数据面。
 */
export type WebdavStreamFilePort = (
	input: WebdavStreamFileInput,
) => Promise<Response>;

/**
 * 协议处理器依赖端口。
 * 03-06 会在这里追加锁存储、文件空间、审计与时钟端口，并在接入层用服务实现注入；
 * 本工单只读方法只需要 streamFile。
 */
export type WebdavProtocolDeps = {
	streamFile: WebdavStreamFilePort;
};
