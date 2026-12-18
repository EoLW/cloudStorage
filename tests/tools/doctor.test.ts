import { describe, expect, it } from "vitest";

import { bunExecutable, runCommand } from "../../scripts/lib/exec";
import { evaluatePostgresExtensions } from "../../scripts/lib/preflight";
import {
	cleanEnv,
	parseLastJsonLine,
	REPO_ROOT,
	runTool,
	runToolJson,
	useTempDir,
} from "./harness";
import { withRedisProbe } from "./redis-fixture";

interface DoctorCheck {
	id: string;
	label: string;
	critical: boolean;
	status: "ok" | "warn" | "fail";
	detail: string;
	fix?: string;
}

interface DoctorJson {
	ok: boolean;
	checks: DoctorCheck[];
	summary: {
		total: number;
		ok: number;
		warnings: number;
		failed: number;
	};
}

const CHECK_IDS = [
	"runtime",
	"env",
	"database",
	"pg_extensions",
	"cache",
	"ports",
	"migrations",
	"playwright",
];

const REQUIRED_ENV_LINES = [
	"DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/cloudstorage",
	"REDIS_URL=redis://127.0.0.1:1",
	`BETTER_AUTH_SECRET=${"a".repeat(32)}`,
	`STORAGE_ENCRYPTION_KEY=${"b".repeat(32)}`,
];

describe("doctor 环境自检命令", () => {
	const temp = useTempDir("cloudstorage-doctor-");

	it.each([
		["noeviction", "ok", "maxmemory-policy noeviction"],
		["allkeys-lru", "warn", "allkeys-lru"],
		[null, "warn", "策略未知（权限受限，请人工确认设为 noeviction）"],
	])("Redis 策略 %s 独立报告，不影响连通性", async (policy, status, detail) => {
		const commands = await withRedisProbe(policy, async (url) => {
			const run = await runCommand(
				bunExecutable(),
				["scripts/doctor.ts", "--json"],
				{
					cwd: REPO_ROOT,
					env: cleanEnv({ CLOUDSTORAGE_ROOT: temp.path, REDIS_URL: url }),
					mode: "capture",
					timeoutMs: 15_000,
				},
			);
			const { checks } = parseLastJsonLine<DoctorJson>(run.stdout);
			expect(checks.find((item) => item.id === "cache")?.status).toBe("ok");
			const check = checks.find((item) => item.id === "redis_policy");
			expect(check).toMatchObject({ critical: false, status });
			expect(check?.detail).toContain(detail);
			if (policy === "allkeys-lru") {
				expect(check?.detail).toMatch(/BullMQ.*执行锁.*WebDAV.*淘汰/);
				expect(check?.fix).toContain("CONFIG SET maxmemory-policy noeviction");
				expect(check?.fix).toMatch(/redis\.conf.*Docker Compose/);
			} else expect(check?.fix).toBeUndefined();
		});
		expect(commands).toEqual(["PING", "INFO MEMORY"]);
	});

	it("拒绝未知参数：--json 下输出单行 JSON 并以 2 退出", () => {
		const run = runTool("scripts/doctor.ts", ["--bogus", "--json"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(2);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const json = parseLastJsonLine<{ ok: boolean; error: string }>(run.stdout);
		expect(json.ok).toBe(false);
		expect(json.error).toContain("未知参数");
		expect(json.error).toContain("--bogus");
	});

	it("缺少环境变量时仍报告全部检查项并给出修复命令", () => {
		const { run, json } = runToolJson<DoctorJson>(
			"scripts/doctor.ts",
			["--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(false);
		const ids = json.checks.map((check) => check.id);
		for (const id of CHECK_IDS) {
			expect(ids).toContain(id);
		}
		const envCheck = json.checks.find((check) => check.id === "env");
		expect(envCheck?.status).toBe("fail");
		expect(envCheck?.fix).toContain("DATABASE_URL");
		for (const check of json.checks) {
			expect(check.label.length).toBeGreaterThan(0);
			if (check.critical && check.status === "fail") {
				expect(check.fix).toBeTruthy();
			}
		}
		expect(json.summary.total).toBe(json.checks.length);
	});

	it("人类可读输出包含每项状态与修复命令，不打印连接堆栈", () => {
		const run = runTool("scripts/doctor.ts", [], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(1);
		for (const label of [
			"运行时",
			"环境变量",
			"数据库",
			"数据库扩展",
			"缓存",
			"端口",
			"迁移",
			"Playwright",
		]) {
			expect(run.stdout).toContain(label);
		}
		expect(run.stdout).toContain("修复：");
		expect(run.stdout).toContain("自检结果");
		const combined = run.stdout + run.stderr;
		expect(combined).not.toMatch(/^\s+at /m);
		expect(combined).not.toContain("node_modules");
	});

	it("必填项齐全但服务不可达时区分数据库与缓存失败", async () => {
		await temp.file(".env", `${REQUIRED_ENV_LINES.join("\n")}\n`);
		const { run, json } = runToolJson<DoctorJson>(
			"scripts/doctor.ts",
			["--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		const envCheck = json.checks.find((check) => check.id === "env");
		expect(envCheck?.status).toBe("ok");
		const databaseCheck = json.checks.find((check) => check.id === "database");
		expect(databaseCheck?.status).toBe("fail");
		expect(databaseCheck?.fix).toContain("docker start pg-dev");
		const cacheCheck = json.checks.find((check) => check.id === "cache");
		expect(cacheCheck?.status).toBe("fail");
		expect(cacheCheck?.fix).toContain("docker start redis-dev");
		const migrationsCheck = json.checks.find(
			(check) => check.id === "migrations",
		);
		expect(migrationsCheck?.status).toBe("fail");
		expect(migrationsCheck?.detail).toContain("无法检查迁移");
	});

	it("在真实仓库根目录运行并输出完整检查项", () => {
		const { run, json } = runToolJson<DoctorJson>(
			"scripts/doctor.ts",
			["--json"],
			{ cwd: REPO_ROOT, timeoutMs: 90_000 },
		);
		expect([0, 1]).toContain(run.status);
		expect(json.ok).toBe(run.status === 0);
		const ids = json.checks.map((check) => check.id);
		for (const id of CHECK_IDS) {
			expect(ids).toContain(id);
		}
	});

	it("PostgreSQL 扩展评估：满足 vector >= 0.7.0 与 pg_trgm 时通过", () => {
		const exact = evaluatePostgresExtensions([
			{ name: "vector", default_version: "0.7.0", installed_version: null },
			{ name: "pg_trgm", default_version: "1.6", installed_version: "1.6" },
		]);
		expect(exact.ok).toBe(true);
		expect(exact.detail).toContain("vector");
		expect(exact.detail).toContain("0.7.0");
		expect(exact.detail).toContain("pg_trgm");

		const newer = evaluatePostgresExtensions([
			{ name: "vector", default_version: "0.8.0", installed_version: "0.8.0" },
			{ name: "pg_trgm", default_version: "1.6", installed_version: "1.6" },
		]);
		expect(newer.ok).toBe(true);
	});

	it("PostgreSQL 扩展评估：缺少 vector 或版本低于 0.7.0 或缺少 pg_trgm 时失败并给出修复指引", () => {
		const missingVector = evaluatePostgresExtensions([
			{ name: "pg_trgm", default_version: "1.6", installed_version: null },
		]);
		expect(missingVector.ok).toBe(false);
		expect(missingVector.detail).toContain("vector");
		expect(missingVector.problems[0]?.fix).toContain("pgvector");

		const outdatedVector = evaluatePostgresExtensions([
			{ name: "vector", default_version: "0.6.2", installed_version: null },
			{ name: "pg_trgm", default_version: "1.6", installed_version: "1.6" },
		]);
		expect(outdatedVector.ok).toBe(false);
		expect(outdatedVector.detail).toContain("0.6.2");
		expect(outdatedVector.detail).toContain("0.7.0");
		expect(outdatedVector.problems[0]?.fix).toContain("0.7.0");

		const installedOldVector = evaluatePostgresExtensions([
			{ name: "vector", default_version: "0.8.0", installed_version: "0.6.0" },
			{ name: "pg_trgm", default_version: "1.6", installed_version: "1.6" },
		]);
		expect(installedOldVector.ok).toBe(false);
		expect(installedOldVector.problems[0]?.fix).toContain(
			"ALTER EXTENSION vector UPDATE",
		);

		const missingTrgm = evaluatePostgresExtensions([
			{ name: "vector", default_version: "0.8.0", installed_version: "0.8.0" },
		]);
		expect(missingTrgm.ok).toBe(false);
		expect(missingTrgm.detail).toContain("pg_trgm");
		expect(missingTrgm.problems[0]?.fix).toContain("pg_trgm");
	});
});
