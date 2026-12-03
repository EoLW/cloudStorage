import "./load-env";
import "varlock/auto-load";

import { ENV as GENERATED_ENV } from "./env";

type GeneratedEnv = Record<string, string | undefined>;

const generated = GENERATED_ENV as unknown as GeneratedEnv | undefined;

function pick(key: string, fallback = ""): string {
	const value = process.env[key] ?? generated?.[key];
	return value === undefined || value === null ? fallback : String(value);
}

export const ENV = {
	NODE_ENV: pick("NODE_ENV", "development"),
	BETTER_AUTH_SECRET: pick("BETTER_AUTH_SECRET"),
	BETTER_AUTH_URL: pick("BETTER_AUTH_URL", "http://localhost:3000"),
	CORS_ORIGIN: pick("CORS_ORIGIN", "http://localhost:3001"),
	APP_URL: pick("APP_URL", "http://localhost:3001"),
	DATABASE_URL: pick("DATABASE_URL"),
	REDIS_URL: pick("REDIS_URL", "redis://127.0.0.1:6379"),
	STORAGE_ROOT: pick("STORAGE_ROOT"),
	STORAGE_ENCRYPTION_KEY: pick("STORAGE_ENCRYPTION_KEY"),
};

export type ServerEnv = typeof ENV;
