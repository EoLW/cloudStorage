import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import type { DatabaseConfig } from "./config";
import { relations } from "./relations";

export function createDb(env: DatabaseConfig) {
	return drizzle(env.DATABASE_URL, { relations });
}

export type PostgresExtensionRow = {
	name: string;
	default_version: string | null;
	installed_version: string | null;
};

export type PostgresExtensionsCheck = {
	ok: boolean;
	detail: string;
	fix?: string;
};

const MIN_PGVECTOR_VERSION = [0, 7, 0] as const;
const PGVECTOR_INSTALL_FIX =
	"安装 pgvector >= 0.7.0 与 pg_trgm（Ubuntu/Debian：sudo apt install postgresql-16-pgvector postgresql-contrib；本机 Docker 改用镜像 pgvector/pgvector:pg17）";

function parseExtVersion(raw: string): number[] {
	return raw
		.trim()
		.replace(/^v/i, "")
		.split(/[.+-]/)
		.map((part) => Number.parseInt(part, 10))
		.filter((value) => Number.isFinite(value));
}

function extVersionAtLeast(
	version: string,
	minimum: readonly number[],
): boolean {
	const parts = parseExtVersion(version);
	if (parts.length === 0) return false;
	for (let index = 0; index < minimum.length; index += 1) {
		const current = parts[index] ?? 0;
		const expected = minimum[index] ?? 0;
		if (current > expected) return true;
		if (current < expected) return false;
	}
	return true;
}

export function evaluatePostgresExtensions(
	rows: readonly PostgresExtensionRow[],
): PostgresExtensionsCheck {
	const byName = new Map(rows.map((row) => [row.name, row]));
	const parts: string[] = [];
	const fixes: string[] = [];

	const vectorRow = byName.get("vector");
	if (!vectorRow) {
		parts.push("缺少 vector（pgvector >= 0.7.0）");
		fixes.push(PGVECTOR_INSTALL_FIX);
	} else {
		const effectiveVersion =
			vectorRow.installed_version ?? vectorRow.default_version ?? "";
		if (
			!effectiveVersion ||
			!extVersionAtLeast(effectiveVersion, MIN_PGVECTOR_VERSION)
		) {
			const canUpgradeInDb =
				Boolean(vectorRow.installed_version) &&
				Boolean(vectorRow.default_version) &&
				extVersionAtLeast(
					vectorRow.default_version ?? "",
					MIN_PGVECTOR_VERSION,
				);
			parts.push(`vector ${effectiveVersion || "未知"}（要求 >= 0.7.0）`);
			fixes.push(
				canUpgradeInDb
					? "在目标数据库执行：ALTER EXTENSION vector UPDATE;"
					: `升级 pgvector 至 >= 0.7.0：${PGVECTOR_INSTALL_FIX}`,
			);
		} else {
			const statusLabel = vectorRow.installed_version ? "已启用" : "可用";
			parts.push(`vector ${effectiveVersion}（${statusLabel}）`);
		}
	}

	const trgmRow = byName.get("pg_trgm");
	if (!trgmRow) {
		parts.push("缺少 pg_trgm");
		fixes.push(
			"安装 PostgreSQL contrib 扩展包（如 sudo apt install postgresql-contrib）以提供 pg_trgm",
		);
	} else {
		const version = trgmRow.installed_version ?? trgmRow.default_version ?? "";
		const statusLabel = trgmRow.installed_version ? "已启用" : "可用";
		parts.push(`pg_trgm ${version || "未知"}（${statusLabel}）`);
	}

	return {
		ok: fixes.length === 0,
		detail: parts.join("；"),
		fix: fixes.length > 0 ? fixes.join("；") : undefined,
	};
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

export async function checkPostgresExtensions(
	databaseUrl: string,
	timeoutMs = 5000,
): Promise<PostgresExtensionsCheck> {
	const pool = new Pool({
		connectionString: databaseUrl,
		connectionTimeoutMillis: timeoutMs,
		max: 1,
	});
	pool.on("error", () => undefined);
	try {
		const result = await pool.query<PostgresExtensionRow>(
			"select name, default_version, installed_version from pg_available_extensions where name in ('vector', 'pg_trgm') order by name",
		);
		return evaluatePostgresExtensions(result.rows);
	} finally {
		await pool.end().catch(() => undefined);
	}
}

export type Database = ReturnType<typeof createDb>;

export type { SQL } from "drizzle-orm";
export * from "./migrate";
export * from "./schema";
