import type { Context as ApiContext } from "@cloudstorage/api/context";

import type { Services } from "./services";

/**
 * 进程内没有请求时的上下文：后台任务与启动期对账都用这一份装配，
 * 避免每个入口各自拼一遍依赖与时钟。
 */
export function systemContext(deps: Services): ApiContext {
	return {
		db: deps.db,
		auth: deps.auth,
		session: null,
		user: null,
		requestHeaders: new Headers(),
		requestSecure: false,
		setCookie: () => undefined,
		ip: "worker",
		requestId: crypto.randomUUID(),
		env: {
			BETTER_AUTH_SECRET: deps.env.BETTER_AUTH_SECRET,
			STORAGE_ENCRYPTION_KEY: deps.env.STORAGE_ENCRYPTION_KEY,
			NODE_ENV: deps.env.NODE_ENV,
			COOKIE_SECURE: deps.env.COOKIE_SECURE,
		},
		storage: deps.storage,
		queue: deps.queue,
		mailer: deps.mailer,
		redis: deps.redis,
		now: () => new Date(),
		aiFetch: deps.aiFetch,
	};
}
