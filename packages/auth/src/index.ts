import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { Database } from "@cloudstorage/db";
import * as schema from "@cloudstorage/db/schema/auth";
import { betterAuth } from "better-auth";
import { username } from "better-auth/plugins";

export type AuthConfig = {
	BETTER_AUTH_URL: string;
	BETTER_AUTH_SECRET: string;
	CORS_ORIGIN: string;
	APP_URL?: string;
	NODE_ENV?: string;
};

export function createAuth(
	env: AuthConfig,
	database: Database,
	desktopOrigins: readonly string[] = [],
) {
	const isProduction = env.NODE_ENV === "production";
	const trustedOrigins = Array.from(
		new Set(
			[
				env.CORS_ORIGIN,
				env.APP_URL,
				env.BETTER_AUTH_URL,
				...desktopOrigins,
			].filter((origin): origin is string => Boolean(origin)),
		),
	);

	return betterAuth({
		appName: "私人云盘",
		database: drizzleAdapter(database, {
			provider: "pg",
			schema,
		}),
		trustedOrigins,
		secret: env.BETTER_AUTH_SECRET,
		baseURL: env.BETTER_AUTH_URL,
		basePath: "/api/auth",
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
			defaultCookieAttributes: {
				sameSite: "lax",
				secure: isProduction,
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
