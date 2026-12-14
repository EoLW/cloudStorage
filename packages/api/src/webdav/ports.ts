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
 * 协议处理器依赖端口。
 * 03-06 会在这里追加文件空间、审计与时钟端口，并在接入层用服务实现注入；
 * 锁存储从 03 起可注入（04 起 LOCK/UNLOCK 迁入模块后使用），缺失或为 null 表示锁存储不可用。
 */
export type WebdavProtocolDeps = {
	streamFile: WebdavStreamFilePort;
	lockStore?: LockStore | null;
};
