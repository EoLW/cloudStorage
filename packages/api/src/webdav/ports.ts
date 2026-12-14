import type { Context as ApiContext } from "@cloudstorage/api/context";
import type { FileSpace } from "@cloudstorage/api/file-space";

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
 * 锁存储端口：锁记录只存令牌与有效期，不引入 owner 与 Depth。
 * 续期与删除必须「比较令牌后原子执行」，由真实实现（Redis Lua）保证；
 * 协议模块只依赖该端口，不导入 Redis 客户端。
 */
export type LockStore = {
	/** 读取当前令牌；不存在或已过期返回 null。 */
	get(key: string): Promise<string | null>;
	/** 仅当键不存在时写入令牌并设置毫秒级 TTL；成功返回 true。 */
	setIfAbsent(key: string, token: string, ttlMs: number): Promise<boolean>;
	/** 仅当当前令牌等于 expectedToken 时续期 ttlMs；命中并续期返回 true。 */
	compareAndRenew(
		key: string,
		expectedToken: string,
		ttlMs: number,
	): Promise<boolean>;
	/** 仅当当前令牌等于 expectedToken 时删除；命中并删除返回 true。 */
	compareAndDelete(key: string, expectedToken: string): Promise<boolean>;
};

/**
 * 文件空间工厂端口：由接入层注入真实 `createFileSpace`。
 * 协议模块只通过该工厂取得文件空间、编排写方法，不自行构造数据库/存储依赖；
 * 时钟随已认证上下文 `context.now` 传入文件空间，不再单设时钟端口。
 */
export type WebdavFileSpaceFactory = (
	context: WebdavRequestContext,
) => FileSpace;

/** 写操作审计条目；actor、IP 与 requestId 由上下文提供，与既有 writeAudit 输入一致。 */
export type WebdavAuditEntry = {
	action: "webdav.write";
	resourceType: "node";
	resourceId: string;
	metadata: Record<string, unknown>;
};

/**
 * 审计端口：由接入层注入真实 `writeAudit`（内部吞错并记录日志，不改变写操作响应）。
 * 协议模块只在写操作业务成功后、返回响应前调用一次。
 */
export type WebdavAuditPort = (
	context: WebdavRequestContext,
	entry: WebdavAuditEntry,
) => Promise<void>;

/**
 * 协议处理器依赖端口。
 * 文件空间工厂与审计端口由接入层用服务实现注入；锁存储缺失或为 null
 * 表示锁存储不可用：LOCK/UNLOCK 与写锁门据此返回 500，绝不静默放行。
 */
export type WebdavProtocolDeps = {
	streamFile: WebdavStreamFilePort;
	createFileSpace: WebdavFileSpaceFactory;
	audit: WebdavAuditPort;
	lockStore?: LockStore | null;
};
