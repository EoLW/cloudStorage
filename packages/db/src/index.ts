import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import type { DatabaseConfig } from "./config";
import { relations } from "./relations";

export function createDb(env: DatabaseConfig) {
	return drizzle(env.DATABASE_URL, { relations });
}

export async function probePostgres(
	databaseUrl: string,
	timeoutMs = 5000,
): Promise<void> {
	const pool = new Pool({
		connectionString: databaseUrl,
		connectionTimeoutMillis: timeoutMs,
		max: 1,
	});
	pool.on("error", () => undefined);
	try {
		await pool.query("select 1");
	} finally {
		await pool.end().catch(() => undefined);
	}
}

export type Database = ReturnType<typeof createDb>;

export type { SQL } from "drizzle-orm";
export * from "./migrate";
export * from "./schema";
