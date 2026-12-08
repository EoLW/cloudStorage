import "./load-env";
import "varlock/auto-load";

import { ENV as GENERATED_ENV } from "./env";

type GeneratedEnv = Record<string, unknown>;

const generated = GENERATED_ENV as unknown as GeneratedEnv | undefined;

function pick(key: string, fallback = ""): string {
	const raw = process.env[key] ?? generated?.[key];
	if (raw === undefined || raw === null) return fallback;
	const value = String(raw);
	return value === "" ? fallback : value;
}

const port = pick("PORT", "3000");

export const ENV = {
	NODE_ENV: pick("NODE_ENV", "development"),
	PORT: port,
	WEB_PORT: pick("WEB_PORT", "3001"),
	BETTER_AUTH_SECRET: pick("BETTER_AUTH_SECRET"),
	CORS_ORIGIN: pick("CORS_ORIGIN", "*"),
	COOKIE_SECURE: pick("COOKIE_SECURE", "auto"),
	API_URL: pick("API_URL"),
	API_INTERNAL_URL: pick("API_INTERNAL_URL", `http://127.0.0.1:${port}`),
	DATABASE_URL: pick("DATABASE_URL"),
	REDIS_URL: pick("REDIS_URL", "redis://127.0.0.1:6379"),
	STORAGE_ROOT: pick("STORAGE_ROOT"),
	STORAGE_ENCRYPTION_KEY: pick("STORAGE_ENCRYPTION_KEY"),
};

export type ServerEnv = typeof ENV;
