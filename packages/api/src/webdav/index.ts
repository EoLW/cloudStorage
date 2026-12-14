/**
 * WebDAV 协议模块的窄公共面（ADR-0017）：只导出接入层与测试实际使用的入口。
 * 内部模块（paths/resolve/xml/lock/write/errors/destination）直接相对导入，不在此转发。
 */
export { unauthorizedResponse } from "./errors";
export {
	createWebdavProtocolHandler,
	type WebdavProtocolHandler,
} from "./handler";
export { lockKey } from "./lock";
export { resolveForwardedPrefix } from "./paths";
export type {
	LockStore,
	WebdavProtocolDeps,
	WebdavRequestContext,
} from "./ports";
