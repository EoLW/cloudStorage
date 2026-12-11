import pg from "pg";
import { describe, expect, it } from "vitest";

import {
	cleanEnv,
	parseLastJsonLine,
	REPO_ROOT,
	readRootEnvValues,
	runTool,
	runToolJson,
	useTempDir,
} from "./harness";

interface PreflightProblem {
	code: string;
	message: string;
	fix: string;
}

interface PreflightJson {
	ok: boolean;
	mode?: string;
	phase?: string;
	problems: PreflightProblem[];
}

const rootDatabaseUrl =
	process.env.DATABASE_URL?.trim() ||
	readRootEnvValues().DATABASE_URL?.trim() ||
	"";

/** 用指定数据库名替换连接串中的库名。 */
function withDatabase(url: string, database: string): string {
	const parsed = new URL(url);
	parsed.pathname = `/${database}`;
	return parsed.toString();
}

/** 在现有 PostgreSQL 实例中创建空数据库（无迁移），用于验证迁移未应用的提示。 */
async function createEmptyDatabase(baseUrl: string): Promise<{
	url: string;
	drop: () => Promise<void>;
}> {
	const name =
		"cloudstorage_preflight_" +
		Date.now() +
		"_" +
		Math.random().toString(36).slice(2, 8);
	const admin = new pg.Client({ connectionString: baseUrl });
	await admin.connect();
	await admin.query(`CREATE DATABASE "${name}"`);
	return {
		url: withDatabase(baseUrl, name),
		drop: async () => {
			try {
				await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
			} finally {
				await admin.end();
			}
		},
	};
}

describe("preflight 预检命令", () => {
	const temp = useTempDir("cloudstorage-preflight-");

	it.skipIf(!rootDatabaseUrl)(
		"light 预检在仓库根目录通过并返回单行 JSON",
		() => {
			const { run, json } = runToolJson<PreflightJson>(
				"scripts/preflight.ts",
				["--mode", "light", "--json"],
				{ cwd: REPO_ROOT },
			);
			expect(run.status).toBe(0);
			expect(json.ok).toBe(true);
			expect(json.mode).toBe("light");
			expect(json.problems).toEqual([]);
			expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		},
	);

	it("缺少 DATABASE_URL 时输出可照做的修复步骤，且 --json 时 stdout 只有 JSON", () => {
		const { run, json } = runToolJson<PreflightJson>(
			"scripts/preflight.ts",
			["--mode", "light", "--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(false);
		const problem = json.problems.find(
			(item) => item.code === "ENV_DATABASE_URL_MISSING",
		);
		expect(problem).toBeDefined();
		expect(problem?.fix).toContain("DATABASE_URL");
		expect(problem?.fix).toContain(".env");
	});

	it("人类可读输出打印修复步骤而不是连接堆栈", () => {
		const run = runTool("scripts/preflight.ts", ["--mode", "light"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(1);
		expect(run.stdout).toContain("修复");
		expect(run.stdout).toContain("DATABASE_URL");
		const combined = run.stdout + run.stderr;
		expect(combined).not.toMatch(/^\s+at /m);
		expect(combined).not.toContain("node_modules");
	});

	it("数据库不可达时报告问题与环境变量修复方式", async () => {
		await temp.file(
			".env",
			"DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/cloudstorage\n",
		);
		const { run, json } = runToolJson<PreflightJson>(
			"scripts/preflight.ts",
			["--mode", "light", "--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		const problem = json.problems.find(
			(item) => item.code === "DB_UNREACHABLE",
		);
		expect(problem).toBeDefined();
		expect(problem?.message).toContain("无法连接 PostgreSQL");
		expect(problem?.fix).toContain("docker start pg-dev");
	});

	it("进程环境变量优先于根 .env", async () => {
		await temp.file(
			".env",
			"DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:5999/from-file\n",
		);
		const { run, json } = runToolJson<PreflightJson>(
			"scripts/preflight.ts",
			["--mode", "light", "--json"],
			{
				cwd: temp.path,
				env: cleanEnv({
					DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/from-env",
				}),
			},
		);
		expect(run.status).toBe(1);
		const problem = json.problems.find(
			(item) => item.code === "DB_UNREACHABLE",
		);
		expect(problem).toBeDefined();
		expect(problem?.message).toContain("127.0.0.1:1");
		expect(problem?.message).not.toContain("5999");
		expect(problem?.message).not.toContain("fixture");
	});

	it.skipIf(!rootDatabaseUrl)(
		"数据库存在但迁移未应用时提示 db:migrate",
		async () => {
			const database = await createEmptyDatabase(rootDatabaseUrl);
			try {
				await temp.file(
					"packages/db/src/migrations/20261201000000_fixture/migration.sql",
					"select 1;\n",
				);
				await temp.file(".env", `DATABASE_URL=${database.url}\n`);
				const { run, json } = runToolJson<PreflightJson>(
					"scripts/preflight.ts",
					["--mode", "light", "--json"],
					{ cwd: temp.path, env: cleanEnv() },
				);
				expect(run.status).toBe(1);
				const problem = json.problems.find(
					(item) => item.code === "MIGRATIONS_PENDING",
				);
				expect(problem).toBeDefined();
				expect(problem?.fix).toContain("bun run db:migrate");
			} finally {
				await database.drop();
			}
		},
		60_000,
	);

	it.skipIf(!rootDatabaseUrl)(
		"heavy 预检报告缓存与端口问题",
		() => {
			const { run, json } = runToolJson<PreflightJson>(
				"scripts/preflight.ts",
				["--mode", "heavy", "--json"],
				{
					cwd: REPO_ROOT,
					env: cleanEnv({
						DATABASE_URL: rootDatabaseUrl,
						REDIS_URL: "redis://127.0.0.1:1",
						PORT: "1",
						WEB_PORT: "2",
					}),
					timeoutMs: 90_000,
				},
			);
			expect(run.status).toBe(1);
			const codes = json.problems.map((item) => item.code);
			expect(codes).toContain("REDIS_UNREACHABLE");
			expect(codes).toContain("API_PORT_CLOSED");
			expect(codes).toContain("WEB_PORT_CLOSED");
		},
		90_000,
	);

	it("preflight 拒绝未知参数：--json 下输出单行 JSON 并以 2 退出", () => {
		const run = runTool("scripts/preflight.ts", ["--bogus", "--json"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(2);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const json = parseLastJsonLine<{ ok: boolean; error: string }>(run.stdout);
		expect(json.ok).toBe(false);
		expect(json.error).toContain("未知参数");
	});

	it("verify 拒绝未知参数：--json 下输出单行 JSON 并以 2 退出", () => {
		const run = runTool("scripts/verify.ts", ["--bogus", "--json"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(2);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const json = parseLastJsonLine<{ ok: boolean; error: string }>(run.stdout);
		expect(json.ok).toBe(false);
		expect(json.error).toContain("未知参数");
	});

	it("verify 在预检失败时直接退出，不执行验证步骤", () => {
		const { run, json } = runToolJson<PreflightJson>(
			"scripts/verify.ts",
			["--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(false);
		expect(json.phase).toBe("preflight");
		expect(run.stdout).not.toContain("只读 lint");
	});
});
