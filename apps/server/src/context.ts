import type { Context as ApiContext, ApiUser } from "@cloudstorage/api/context";
import { normalizeCookieSecure, resolveCookieSecure } from "@cloudstorage/auth";
import { eq, user } from "@cloudstorage/db";
import type { Context as HonoContext } from "hono";

import type { Services } from "./services";

export type CreateContextOptions = {
	deps: Services;
	context: HonoContext;
	cookies: string[];
};

function clientIp(c: HonoContext): string {
	const forwarded = c.req.header("x-forwarded-for");
	if (forwarded) return forwarded.split(",")[0]?.trim() || "127.0.0.1";
	return c.req.header("x-real-ip") ?? "127.0.0.1";
}

export async function loadApiUser(
	deps: Services,
	userId: string,
): Promise<ApiUser | null> {
	const rows = await deps.db
		.select()
		.from(user)
		.where(eq(user.id, userId))
		.limit(1);
	const row = rows[0];
	if (!row) return null;
	return {
		id: row.id,
		name: row.name,
		email: row.email,
		emailVerified: Boolean(row.emailVerified),
		username: row.username,
		displayUsername: row.displayUsername,
		role: row.role === "founder" ? "founder" : "admin",
		mustChangePassword: Boolean(row.mustChangePassword),
		disabled: Boolean(row.disabled),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

export async function createContext({
	deps,
	context,
	cookies,
}: CreateContextOptions): Promise<ApiContext> {
	const session = await deps.auth.api
		.getSession({ headers: context.req.raw.headers })
		.catch(() => null);
	const sessionUser = session?.user;
	const apiUser = sessionUser ? await loadApiUser(deps, sessionUser.id) : null;

	return {
		...createRequestContext(deps, context),
		session: apiUser ? session : null,
		user: apiUser,
		setCookie: (cookie) => {
			cookies.push(cookie);
		},
	};
}

// 协议入口自行验证凭据，不读取管理中心 Cookie。
export function createRequestContext(
	deps: Services,
	context: HonoContext,
): ApiContext {
	return {
		db: deps.db,
		auth: deps.auth,
		session: null,
		user: null,
		requestHeaders: context.req.raw.headers,
		requestSecure: resolveCookieSecure(context.req.raw, deps.env.COOKIE_SECURE),
		setCookie: () => undefined,
		ip: clientIp(context),
		requestId: context.req.header("x-request-id") ?? crypto.randomUUID(),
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
		now: deps.now ?? (() => new Date()),
		aiFetch: deps.aiFetch,
	};
}

export type Context = ApiContext;

export function createUserContext(input: {
	deps: Services;
	user: ApiUser;
	headers: Headers;
	ip?: string;
	requestId?: string;
}): ApiContext {
	const { deps, user } = input;
	return {
		db: deps.db,
		auth: deps.auth,
		session: {
			user: { id: user.id, email: user.email, name: user.name },
			session: { id: `dav_${user.id}`, userId: user.id },
		} as never,
		user,
		requestHeaders: input.headers,
		requestSecure: normalizeCookieSecure(deps.env.COOKIE_SECURE) === "true",
		setCookie: () => undefined,
		ip: input.ip ?? "127.0.0.1",
		requestId: input.requestId ?? crypto.randomUUID(),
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
