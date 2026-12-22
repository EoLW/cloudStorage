import { resolve } from "node:path";
import { Client, escapeIdentifier } from "pg";

import { createDb, runMigrations } from "../../packages/db/src";
import { resolveEnv } from "../../scripts/lib/env";

const root = resolve(import.meta.dirname, "../..");

export function selectTestDatabase(env: NodeJS.ProcessEnv) {
	const explicit = env.TEST_DATABASE_URL?.trim();
	if (explicit) return { url: explicit };
	const primary = env.DATABASE_URL?.trim();
	if (!primary)
		throw new Error(
			"请在进程环境或根 .env 设置 DATABASE_URL 或 TEST_DATABASE_URL。",
		);
	if (
		(env.CI && env.CI !== "false" && env.CI !== "0") ||
		env.CLOUDSTORAGE_TEST_USE_PRIMARY_DB === "1"
	) {
		return { url: primary };
	}

	let url: URL;
	let name: string;
	try {
		url = new URL(primary);
		name = decodeURI(url.pathname.slice(1));
	} catch {
		throw new Error(
			"DATABASE_URL 无效，请检查连接串或设置 TEST_DATABASE_URL。",
		);
	}
	const database = `${name}_test`;
	// PostgreSQL 会截断过长的标识符，禁止派生到有歧义的目标。
	if (
		!["postgres:", "postgresql:"].includes(url.protocol) ||
		!name ||
		name.includes("\0") ||
		url.searchParams.has("database") ||
		url.searchParams.has("dbname") ||
		Buffer.byteLength(database) > 63
	) {
		throw new Error(
			"无法安全派生隔离库，请用 TEST_DATABASE_URL 指定已迁移的测试库。",
		);
	}
	const testPath = `${url.pathname}_test`;
	url.pathname = "/postgres";
	const maintenanceUrl = url.href;
	url.pathname = testPath;
	return { url: url.href, database, maintenanceUrl };
}

async function ensureDatabase(maintenanceUrl: string, database: string) {
	const client = new Client({
		connectionString: maintenanceUrl,
		connectionTimeoutMillis: 5000,
	});
	try {
		await client.connect();
		const existing = await client.query(
			"SELECT 1 FROM pg_database WHERE datname = $1",
			[database],
		);
		if (!existing.rowCount) {
			await client.query(`CREATE DATABASE ${escapeIdentifier(database)}`);
		}
	} catch (cause) {
		throw new Error(
			`无法通过维护库 postgres 创建或检查 ${database}。请检查连接、CREATEDB 权限，或设置 TEST_DATABASE_URL 指向已迁移的专用库。`,
			{ cause },
		);
	} finally {
		await client.end();
	}
}

export default async function setup() {
	// 只有进程的 CI 标志可以跳过隔离，避免根 .env 中的 CI 字段误用开发库。
	const target = selectTestDatabase({
		...resolveEnv(root),
		CI: process.env.CI,
	});
	if (target.database) {
		await ensureDatabase(target.maintenanceUrl, target.database);
		const db = createDb({ DATABASE_URL: target.url });
		try {
			const { rows } = await db.$client.query(
				"SELECT current_database() AS name",
			);
			if (rows[0]?.name !== target.database)
				throw new Error("连接的数据库与派生库不符，拒绝迁移。");
			// 仓库迁移同时安装 vector 和 pg_trgm。
			await runMigrations(db, resolve(root, "packages/db/src/migrations"));
			console.info(`[Vitest] 已准备隔离库 ${target.database}`);
		} catch (cause) {
			throw new Error(
				`测试库 ${target.database} 迁移失败，请检查 vector、pg_trgm 和建表权限。`,
				{ cause },
			);
		} finally {
			await db.$client.end();
		}
	}
	process.env.DATABASE_URL = target.url;
}
