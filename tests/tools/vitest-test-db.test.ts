import { Client } from "pg";
import { describe, expect, it } from "vitest";

import { selectTestDatabase } from "../setup/vitest-test-db";

const DATABASE_URL = "postgresql://localhost:5432/cloudstorage?sslmode=disable";
const TEST_DATABASE_URL = "postgresql://localhost/custom";

describe("Vitest 数据库选择", () => {
	it("显式测试库优先于 CI 和主库开关，允许单独配置", () => {
		for (const env of [
			{},
			{ DATABASE_URL, CI: "true", CLOUDSTORAGE_TEST_USE_PRIMARY_DB: "1" },
		]) {
			expect(selectTestDatabase({ ...env, TEST_DATABASE_URL })).toEqual({
				url: TEST_DATABASE_URL,
			});
		}
	});

	it("CI 与显式主库模式直接使用已迁移的库", () => {
		for (const env of [
			{ CI: "true" },
			{ CLOUDSTORAGE_TEST_USE_PRIMARY_DB: "1" },
		]) {
			expect(selectTestDatabase({ ...env, DATABASE_URL })).toEqual({
				url: DATABASE_URL,
			});
		}
	});

	it("本地保留连接参数，维护库与测试库分离", () => {
		expect(selectTestDatabase({ DATABASE_URL, CI: "false" })).toEqual({
			url: "postgresql://localhost:5432/cloudstorage_test?sslmode=disable",
			maintenanceUrl: "postgresql://localhost:5432/postgres?sslmode=disable",
			database: "cloudstorage_test",
		});
	});

	it("缺少库名、库名截断或参数覆盖时拒绝回退主库", () => {
		for (const path of ["", "%ZZ", "db?database=db", "库".repeat(20)]) {
			expect(() =>
				selectTestDatabase({ DATABASE_URL: `postgresql://localhost/${path}` }),
			).toThrow("TEST_DATABASE_URL");
		}
	});

	it("fork 中的 DATABASE_URL 能访问已迁移的库及所需扩展", async () => {
		const url = process.env.DATABASE_URL;
		if (!url) throw new Error("Vitest 未向 fork 传递 DATABASE_URL");
		const client = new Client({ connectionString: url });
		try {
			await client.connect();
			const { rows } = await client.query(
				"SELECT current_database() AS name, to_regclass('ai_document_indexes') AS indexes, ARRAY(SELECT extname FROM pg_extension WHERE extname IN ('vector', 'pg_trgm') ORDER BY extname)::text[] AS extensions",
			);
			expect(rows[0]).toEqual({
				name: decodeURI(new URL(url).pathname.slice(1)),
				indexes: "ai_document_indexes",
				extensions: ["pg_trgm", "vector"],
			});
		} finally {
			await client.end();
		}
	});
});
