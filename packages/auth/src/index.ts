import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { Database } from "@cloudstorage/db";
import * as schema from "@cloudstorage/db/schema/auth";
import { betterAuth } from "better-auth";
import { username } from "better-auth/plugins";

export type CookieSecureMode = "auto" | "true" | "false";

export function normalizeCookieSecure(
	value: string | boolean | null | undefined,
): CookieSecureMode {
	if (value === true) return "true";
	if (value === false) return "false";
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return "true";
		if (normalized === "false") return "false";
		if (normalized === "auto") return "auto";
	}
	return "auto";
}

export function parseCorsOrigins(corsOriginConfig: string | null | undefined): {
	allowAll: boolean;
	origins: string[];
} {
	const raw = (corsOriginConfig ?? "").trim();
	if (!raw || raw === "*") {
		return { allowAll: true, origins: [] };
	}
	const origins = Array.from(
		new Set(
			raw
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean),
		),
	);
	return { allowAll: false, origins };
}

export function resolveAllowedOrigin(
	originHeader: string | null | undefined,
	corsOriginConfig: string | null | undefined,
): string | null {
	const origin = (originHeader ?? "").trim();
	if (!origin || origin.toLowerCase() === "null") {
		return null;
	}
	const parsed = parseCorsOrigins(corsOriginConfig);
	if (parsed.allowAll) {
		return origin;
	}
	return parsed.origins.includes(origin) ? origin : null;
}

export function resolveCookieSecure(
	request: Request,
	cookieSecure: string | boolean | null | undefined,
): boolean {
	const mode = normalizeCookieSecure(cookieSecure);
	if (mode === "true") return true;
	if (mode === "false") return false;
	try {
		if (new URL(request.url).protocol === "https:") {
			return true;
		}
	} catch {
		// 忽略非法请求 URL，继续回退检查代理协议头
	}
	const forwardedProto = request.headers.get("x-forwarded-proto");
	if (forwardedProto) {
		const protos = forwardedProto
			.split(",")
			.map((item) => item.trim().toLowerCase())
			.filter(Boolean);
		if (protos.includes("https")) {
			return true;
		}
	}
	return false;
}

export function applyCookieSecure(
	setCookieHeader: string,
	secure: boolean,
): string {
	const parts = setCookieHeader
		.split(";")
		.map((part) => part.trim())
		.filter(Boolean);
	if (!parts.length) return "";
	const [nameValue, ...attrs] = parts;
	const filtered = attrs.filter((attr) => attr.toLowerCase() !== "secure");
	if (secure) {
		filtered.push("Secure");
	}
	return [nameValue, ...filtered].join("; ");
}

function originFromReferer(referer: string | null | undefined): string | null {
	const raw = (referer ?? "").trim();
	if (!raw) return null;
	try {
		const origin = new URL(raw).origin;
		return origin && origin !== "null" ? origin : null;
	} catch {
		return null;
	}
}

export type AuthConfig = {
	BETTER_AUTH_SECRET: string;
	CORS_ORIGIN?: string;
	COOKIE_SECURE?: string | boolean;
	NODE_ENV?: string;
};

export function createAuth(
	env: AuthConfig,
	database: Database,
	extraOrigins: readonly string[] = [],
) {
	const useSecureCookies = normalizeCookieSecure(env.COOKIE_SECURE) === "true";
	const parsedCors = parseCorsOrigins(env.CORS_ORIGIN);
	const normalizedExtraOrigins = extraOrigins
		.map((origin) => origin.trim())
		.filter((origin) => Boolean(origin) && origin !== "*");

	return betterAuth({
		appName: "私人云盘",
		database: drizzleAdapter(database, {
			provider: "pg",
			schema,
		}),
		trustedOrigins: (request?: Request) => {
			if (!parsedCors.allowAll) {
				return Array.from(
					new Set([...parsedCors.origins, ...normalizedExtraOrigins]),
				);
			}
			const origins: string[] = [];
			const origin = resolveAllowedOrigin(
				request?.headers.get("origin"),
				env.CORS_ORIGIN,
			);
			if (origin) origins.push(origin);
			const refererOrigin = resolveAllowedOrigin(
				originFromReferer(request?.headers.get("referer")),
				env.CORS_ORIGIN,
			);
			if (refererOrigin) origins.push(refererOrigin);
			for (const extra of normalizedExtraOrigins) {
				origins.push(extra);
			}
			return Array.from(new Set(origins));
		},
		secret: env.BETTER_AUTH_SECRET,
		emailAndPassword: {
			enabled: true,
			disableSignUp: true,
			minPasswordLength: 8,
			maxPasswordLength: 256,
			autoSignIn: false,
		},
		session: {
			expiresIn: 60 * 60 * 24 * 7,
			updateAge: 60 * 60 * 24,
		},
		user: {
			additionalFields: {
				role: {
					type: "string",
					required: false,
					defaultValue: "admin",
					input: false,
				},
				mustChangePassword: {
					type: "boolean",
					required: false,
					defaultValue: false,
					input: false,
				},
				disabled: {
					type: "boolean",
					required: false,
					defaultValue: false,
					input: false,
				},
			},
		},
		rateLimit: {
			enabled: true,
			window: 60,
			max: 30,
		},
		advanced: {
			useSecureCookies,
			defaultCookieAttributes: {
				sameSite: "lax",
				secure: useSecureCookies,
				httpOnly: true,
				path: "/",
			},
		},
		plugins: [
			username({
				minUsernameLength: 3,
				maxUsernameLength: 32,
				usernameValidator: (value) => /^[a-zA-Z0-9_.-]{3,32}$/.test(value),
				displayUsernameNormalization: false,
			}),
		],
	});
}

export type Auth = ReturnType<typeof createAuth>;
export type Session = Auth["$Infer"]["Session"];
export type AuthUser = Session["user"];

export { hashPassword as hashAuthPassword } from "better-auth/crypto";
