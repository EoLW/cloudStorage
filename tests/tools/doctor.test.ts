import { randomUUID } from "node:crypto";
import { rmdir, symlink, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";

import { Client } from "pg";
import { describe, expect, it } from "vitest";

import {
	type AiDoctorReport as AiDoctorJson,
	sanitizeAiBaseUrl,
} from "../../scripts/lib/ai-doctor";
import { bunExecutable, runCommand } from "../../scripts/lib/exec";
import { evaluatePostgresExtensions } from "../../scripts/lib/preflight";
import { requireTestDatabaseUrl } from "../setup/test-database-url";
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

interface NodeSpec {
	id?: string;
	name: string;
	type?: "file" | "folder";
	deleted?: boolean;
	index?: {
		status: string;
		error?: string | null;
		updatedAt?: string;
	};
}

async function openTestDb(): Promise<Client> {
	const client = new Client({ connectionString: requireTestDatabaseUrl() });
	await client.connect();
	return client;
}

async function setAiConfig(client: Client, value: unknown): Promise<void> {
	await client.query(
		"insert into app_settings (key, value) values ($1, $2::jsonb) " +
			"on conflict (key) do update set value = excluded.value, updated_at = now()",
		["ai.config", JSON.stringify(value)],
	);
}

async function withAiDb<T>(
	run: (fixture: {
		client: Client;
		databaseUrl: string;
		addNode: (spec: NodeSpec) => Promise<string>;
	}) => Promise<T>,
): Promise<T> {
	const admin = await openTestDb();
	const schema = `ai_doctor_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
	let client: Client | undefined;
	try {
		await admin.query(`create schema ${schema}`);
		const url = new URL(requireTestDatabaseUrl());
		url.searchParams.set("options", `-csearch_path=${schema}`);
		const databaseUrl = url.href;
		client = new Client({ connectionString: databaseUrl });
		await client.connect();
		await client.query(
			"create table drive_nodes (" +
				"id text primary key, " +
				"parent_key text not null default 'root', " +
				"name text not null, " +
				"name_normalized text not null, " +
				"type text not null, " +
				"deleted_at timestamptz, " +
				"updated_at timestamptz not null default now())",
		);
		await client.query(
			"create table ai_document_indexes (" +
				"node_id text primary key references drive_nodes(id) on delete cascade, " +
				"status text not null default 'pending', " +
				"error text, " +
				"chunk_count integer not null default 0, " +
				"updated_at timestamptz not null default now())",
		);
		await client.query(
			"create table app_settings (" +
				"key text primary key, " +
				"value jsonb, " +
				"updated_at timestamptz not null default now())",
		);
		return await run({
			client,
			databaseUrl,
			addNode: async (spec) => {
				const id = spec.id ?? randomUUID();
				await client?.query(
					"insert into drive_nodes " +
						"(id, parent_key, name, name_normalized, type, deleted_at) " +
						"values ($1, 'root', $2, $3, $4, $5)",
					[
						id,
						spec.name,
						`${spec.name.toLowerCase()}-${id}`,
						spec.type ?? "file",
						spec.deleted ? "2026-01-01T00:00:00.000Z" : null,
					],
				);
				if (spec.index) {
					await client?.query(
						"insert into ai_document_indexes " +
							"(node_id, status, error, updated_at) " +
							"values ($1, $2, $3, $4)",
						[
							id,
							spec.index.status,
							spec.index.error ?? null,
							spec.index.updatedAt ?? new Date().toISOString(),
						],
					);
				}
				return id;
			},
		});
	} finally {
		if (client) await client.end().catch(() => undefined);
		await admin
			.query(`drop schema if exists ${schema} cascade`)
			.catch(() => undefined);
		await admin.end().catch(() => undefined);
	}
}

const CHECKED_QUALITY = {
	hit: null,
	mrr: null,
	allMRR: null,
	cited: null,
	facts: null,
	falseRefusal: null,
	refusal: null,
	multi: null,
};

function evaluationSummary(
	options: {
		status?: "passed" | "warning" | "failed" | "incomplete" | "checked";
		ok?: boolean;
		suite?: "smoke" | "core" | "full";
		quality?: Record<string, number | null>;
	} = {},
): string {
	const status = options.status ?? "passed";
	const quality =
		options.quality ??
		(status === "checked"
			? CHECKED_QUALITY
			: {
					hit: 0.9,
					mrr: 0.8,
					allMRR: 0.5,
					cited: 0.9,
					facts: 0.9,
					falseRefusal: 0,
					refusal: 1,
					multi: 1,
				});
	return JSON.stringify(
		{
			version: 1,
			ok: options.ok ?? true,
			status,
			context: {
				corpus: "a".repeat(64),
				dataset: "b".repeat(64),
				scoring: 3,
				suite: options.suite ?? "full",
				fixtures: false,
			},
			config: {
				source: "declared",
				topK: 12,
				minSimilarity: 0.25,
				tag: null,
			},
			hard: [],
			warnings: [],
			metrics: { quality },
		},
		null,
		2,
	);
}

async function setMtime(filePath: string, iso: string): Promise<void> {
	const date = new Date(iso);
	await utimes(filePath, date, date);
}

describe("doctor --ai 独立只读 AI 诊断", () => {
	const temp = useTempDir("cloudstorage-ai-doctor-");

	it("地址脱敏只保留源站并拒绝非法值", () => {
		expect(
			sanitizeAiBaseUrl(
				"https://user:pass@api.example.com:8443/v1/chat?token=secret#frag",
			),
		).toBe("https://api.example.com:8443");
		expect(sanitizeAiBaseUrl("http://api.example.com/v1")).toBe(
			"http://api.example.com",
		);
		expect(sanitizeAiBaseUrl("not-a-url token=secret")).toBeNull();
		expect(sanitizeAiBaseUrl("ftp://user:pass@example.com/file")).toBeNull();
		expect(sanitizeAiBaseUrl("   ")).toBeNull();
	});

	it("AI 模式拒绝未知参数：--json 下输出单行 JSON 并以 2 退出", () => {
		const run = runTool("scripts/doctor.ts", ["--ai", "--bogus", "--json"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(2);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const json = parseLastJsonLine<{ ok: boolean; error: string }>(run.stdout);
		expect(json.ok).toBe(false);
		expect(json.error).toContain("未知参数");
		expect(json.error).not.toContain("--bogus");
	});

	it("缺少 DATABASE_URL 时退出码 1，人类可读与 JSON 都不打印堆栈", () => {
		const { run, json } = runToolJson<AiDoctorJson>(
			"scripts/doctor.ts",
			["--ai", "--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(false);
		expect(json.mode).toBe("ai");
		const failedCheck = json.checks.find((check) => check.status === "fail");
		expect(failedCheck?.detail).toContain("DATABASE_URL");
		expect(failedCheck?.fix).toContain("DATABASE_URL");
		const combined = run.stdout + run.stderr;
		expect(combined).not.toMatch(/^\s+at /m);
		expect(combined).not.toContain("node_modules");

		const human = runTool("scripts/doctor.ts", ["--ai"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(human.status).toBe(1);
		expect(human.stdout).toContain("AI");
		expect(human.stdout).toContain("DATABASE_URL");
		expect(human.stdout).toContain("修复：");
		expect(human.stdout + human.stderr).not.toMatch(/^\s+at /m);
	});

	it("数据库连接失败时退出码 1，且不回显凭据或原始错误", async () => {
		const secret = "SuperSecretPass123";
		await temp.file(
			".env",
			`DATABASE_URL=postgresql://fixture:${secret}@127.0.0.1:1/cloudstorage\n`,
		);
		const { run, json } = runToolJson<AiDoctorJson>(
			"scripts/doctor.ts",
			["--ai", "--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(false);
		const failedCheck = json.checks.find((check) => check.status === "fail");
		expect(failedCheck?.detail).toContain("数据库连接失败");
		expect(failedCheck?.fix).toContain("docker start pg-dev");
		const combined = run.stdout + run.stderr;
		for (const hidden of [
			secret,
			"fixture",
			"postgresql://",
			"ECONNREFUSED",
			"127.0.0.1:1",
		]) {
			expect(combined).not.toContain(hidden);
		}

		const human = runTool("scripts/doctor.ts", ["--ai"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(human.status).toBe(1);
		const humanCombined = human.stdout + human.stderr;
		expect(humanCombined).not.toContain(secret);
		expect(humanCombined).not.toContain("ECONNREFUSED");
	});

	it("缺少 AI 相关数据表时退出码 1，且不回显原始数据库错误", () => {
		const url = new URL(requireTestDatabaseUrl());
		url.searchParams.set("options", "-csearch_path=missing_ai_doctor_schema");
		const { run, json } = runToolJson<AiDoctorJson>(
			"scripts/doctor.ts",
			["--ai", "--json"],
			{
				cwd: temp.path,
				env: cleanEnv({ DATABASE_URL: url.href }),
			},
		);
		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		const failedCheck = json.checks.find((check) => check.status === "fail");
		expect(failedCheck?.detail).toContain("缺少数据表");
		expect(failedCheck?.fix).toContain("db:migrate");
		const combined = run.stdout + run.stderr;
		expect(combined).not.toContain("does not exist");
		expect(combined).not.toContain('relation "');
	});

	it("配置、非回收站索引统计与最近失败明细脱敏输出，JSON 单行无密钥", async () => {
		const suffix = randomUUID().slice(0, 8);
		const chatSecret = `chat-secret-${suffix}-123456`;
		const embeddingSecret = `embed-secret-${suffix}-654321`;
		const readyName = `ready-${suffix}.txt`;
		const failBName = `failed-${suffix}-b.txt`;
		const tieTime = "2026-01-02T00:00:00.000Z";
		const longError = `sk-live-${"z".repeat(60)} Bearer ${"y".repeat(40)} password=TopSecret${suffix} ${"e".repeat(260)}`;
		await withAiDb(async ({ client, databaseUrl, addNode }) => {
			await setAiConfig(client, {
				enabled: true,
				chat: {
					baseUrl:
						"https://chat-user:chat-pass@api.chat.example:8443/v1/chat?api_key=queryleak#fragment",
					apiKeyEncrypted: chatSecret,
					model: "deepseek-chat",
				},
				embedding: {
					baseUrl:
						"http://embed-user:embed-pass@embed.example:8080/v1?token=queryleak2#frag",
					apiKeyEncrypted: embeddingSecret,
					model: "BAAI/bge-m3",
					dimensions: 1024,
					sendDimensions: true,
				},
				retrieval: {
					topK: 12,
					minSimilarity: 0.25,
					maxFileSizeMb: 20,
				},
			});
			await addNode({
				name: readyName,
				index: { status: "ready", updatedAt: "2026-01-01T00:00:00.000Z" },
			});
			await addNode({
				name: `pending-${suffix}.txt`,
				index: { status: "pending" },
			});
			await addNode({
				name: `indexing-${suffix}.txt`,
				index: { status: "indexing" },
			});
			await addNode({
				name: `skipped-${suffix}.txt`,
				index: { status: "skipped" },
			});
			await addNode({
				name: failBName,
				id: `${suffix}-fail-b`,
				index: { status: "failed", error: longError, updatedAt: tieTime },
			});
			await addNode({
				name: `failed-${suffix}-a.txt`,
				id: `${suffix}-fail-a`,
				index: {
					status: "failed",
					error: `credential=leak-${suffix}\n${"F".repeat(250)}`,
					updatedAt: tieTime,
				},
			});
			await addNode({
				name: `old-${suffix}.txt`,
				id: `${suffix}-fail-c`,
				index: {
					status: "failed",
					error: "old failure",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			});
			for (let index = 4; index <= 11; index += 1) {
				await addNode({
					name: `extra-${suffix}-${index}.txt`,
					id: `${suffix}-fail-${String(index).padStart(2, "0")}`,
					index: {
						status: "failed",
						error: `failure ${index}`,
						updatedAt: `2025-12-${String(32 - index).padStart(2, "0")}T00:00:00.000Z`,
					},
				});
			}
			await addNode({
				name: `trashed-${suffix}.txt`,
				deleted: true,
				index: {
					status: "failed",
					error: "should be hidden",
					updatedAt: "2026-02-01T00:00:00.000Z",
				},
			});
			await addNode({
				name: `folder-${suffix}`,
				type: "folder",
				index: {
					status: "ready",
					error: null,
					updatedAt: "2026-02-01T00:00:00.000Z",
				},
			});
			await addNode({ name: `unindexed-${suffix}.txt` });

			const { run, json } = runToolJson<AiDoctorJson>(
				"scripts/doctor.ts",
				["--ai", "--json"],
				{
					cwd: temp.path,
					env: cleanEnv({ DATABASE_URL: databaseUrl }),
				},
			);
			expect(run.status).toBe(0);
			expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
			expect(json.ok).toBe(true);
			expect(json.mode).toBe("ai");
			if (!json.config || !json.indexes) {
				throw new Error("缺少 AI 配置或索引字段");
			}
			expect(json.config).toMatchObject({
				configured: true,
				enabled: true,
				chat: {
					baseUrl: "https://api.chat.example:8443",
					model: "deepseek-chat",
					hasKey: true,
				},
				embedding: {
					baseUrl: "http://embed.example:8080",
					model: "BAAI/bge-m3",
					dimensions: 1024,
					sendDimensions: true,
					hasKey: true,
				},
				retrieval: {
					topK: 12,
					minSimilarity: 0.25,
					maxFileSizeMb: 20,
				},
			});
			expect(json.indexes.total).toBe(15);
			expect(json.indexes.counts).toMatchObject({
				ready: 1,
				pending: 1,
				indexing: 1,
				skipped: 1,
				failed: 11,
			});
			expect(json.indexes.recentFailed).toHaveLength(10);
			expect(json.indexes.recentFailed[0]?.nodeId).toBe(`${suffix}-fail-a`);
			expect(json.indexes.recentFailed[1]?.nodeId).toBe(`${suffix}-fail-b`);
			expect(json.indexes.recentFailed[0]?.updatedAt).toBe(tieTime);
			const firstError = json.indexes.recentFailed[0]?.error ?? "";
			expect(firstError.length).toBeLessThanOrEqual(200);
			expect(firstError.endsWith("…")).toBe(true);
			expect(firstError).toContain("[REDACTED]");
			expect(firstError).not.toContain(`leak-${suffix}`);
			const secondError = json.indexes.recentFailed[1]?.error ?? "";
			expect(secondError.length).toBeLessThanOrEqual(200);
			expect(secondError.endsWith("…")).toBe(true);
			expect(secondError).not.toContain("sk-live");
			expect(secondError).not.toContain(`TopSecret${suffix}`);
			expect(secondError).not.toContain("Bearer y");
			expect(json.recentEvaluation).toBeNull();
			expect(json.warnings.join("\n")).toContain("无本地评测记录");
			const combined = run.stdout + run.stderr;
			for (const secret of [
				chatSecret,
				embeddingSecret,
				"chat-pass",
				"embed-pass",
				"queryleak",
				"queryleak2",
				`TopSecret${suffix}`,
				`leak-${suffix}`,
				"sk-live",
				"should be hidden",
			]) {
				expect(combined).not.toContain(secret);
			}

			const human = runTool("scripts/doctor.ts", ["--ai"], {
				cwd: temp.path,
				env: cleanEnv({ DATABASE_URL: databaseUrl }),
			});
			expect(human.status).toBe(0);
			expect(human.stdout).toContain("AI 配置");
			expect(human.stdout).toContain("AI 索引统计");
			expect(human.stdout).toContain("最近失败索引明细");
			expect(human.stdout).toContain("deepseek-chat");
			expect(human.stdout).not.toContain(chatSecret);
			expect(human.stdout).not.toContain("chat-pass");
		});
	});

	it("AI 配置未启用或地址非法时仅告警且不回显非法地址与密钥", async () => {
		await withAiDb(async ({ client, databaseUrl }) => {
			await setAiConfig(client, {
				enabled: false,
				chat: {
					baseUrl: "not a valid url secret-chat-key-123",
					apiKeyEncrypted: "encrypted-chat-key-987",
					model: "model\nBearer abc123",
				},
				embedding: {
					baseUrl: "ftp://user:pass@embed.example/file",
					apiKeyEncrypted: "",
					model: "embed-model",
					dimensions: 768,
				},
			});
			const { run, json } = runToolJson<AiDoctorJson>(
				"scripts/doctor.ts",
				["--ai", "--json"],
				{
					cwd: temp.path,
					env: cleanEnv({ DATABASE_URL: databaseUrl }),
				},
			);
			expect(run.status).toBe(0);
			expect(json.ok).toBe(true);
			if (!json.config) throw new Error("缺少 AI 配置字段");
			expect(json.config.configured).toBe(false);
			expect(json.config.enabled).toBe(false);
			expect(json.config.chat.baseUrl).toBeNull();
			expect(json.config.chat.hasKey).toBe(true);
			expect(json.config.chat.model).not.toContain("abc123");
			expect(json.config.embedding.baseUrl).toBeNull();
			expect(json.config.embedding.hasKey).toBe(false);
			expect(json.config.embedding.dimensions).toBe(768);
			expect(json.warnings.join("\n")).toContain("未配置完整");
			const combined = run.stdout + run.stderr;
			for (const hidden of [
				"secret-chat-key-123",
				"encrypted-chat-key-987",
				"ftp://",
				"user:pass",
				"Bearer abc123",
			]) {
				expect(combined).not.toContain(hidden);
			}
		});
	});

	it("仅校准目录时视为无本地评测记录，不读取私密目录", async () => {
		await temp.mkdirp("test-results/rag-eval/ci/calibration-batch");
		await temp.file(
			"test-results/rag-eval/ci/calibration-batch/calibration-report.md",
			"# 校准\n",
		);
		await temp.file(
			"test-results/rag-eval/ci/calibration-batch/baseline.json",
			"{}\n",
		);
		const privateSummary = await temp.file(
			"test-results/rag-eval/private/private-run/summary.json",
			evaluationSummary({ status: "passed" }),
		);
		await setMtime(privateSummary, "2026-03-01T00:00:00.000Z");
		await withAiDb(async ({ databaseUrl }) => {
			const { run, json } = runToolJson<AiDoctorJson>(
				"scripts/doctor.ts",
				["--ai", "--json"],
				{
					cwd: temp.path,
					env: cleanEnv({ DATABASE_URL: databaseUrl }),
				},
			);
			expect(run.status).toBe(0);
			expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
			expect(json.recentEvaluation).toBeNull();
			const evaluationCheck = json.checks.find(
				(check) => check.id === "ai_recent_evaluation",
			);
			expect(evaluationCheck?.status).toBe("warn");
			expect(evaluationCheck?.detail).toContain("无本地评测记录");
			expect(json.warnings.join("\n")).toContain("无本地评测记录");
		});
	});

	it("按 mtime 选择最新有效摘要并标识预检摘要，跳过损坏、私密与链接目录", async () => {
		const passedRun = "11111111-1111-4111-8111-111111111111";
		const passedSummary = await temp.file(
			`test-results/rag-eval/ci/${passedRun}/summary.json`,
			evaluationSummary({ status: "passed" }),
		);
		await setMtime(passedSummary, "2026-01-01T00:00:00.000Z");

		const checkedRun = "22222222-2222-4222-8222-222222222222";
		const checkedSummary = await temp.file(
			`test-results/rag-eval/ci/${checkedRun}/summary.json`,
			evaluationSummary({ status: "checked", suite: "smoke" }),
		);
		await setMtime(checkedSummary, "2026-01-02T00:00:00.000Z");

		const corruptSummary = await temp.file(
			"test-results/rag-eval/ci/33333333-3333-4333-8333-333333333333/summary.json",
			"{ not json",
		);
		await setMtime(corruptSummary, "2026-01-03T00:00:00.000Z");

		const invalidShape = await temp.file(
			"test-results/rag-eval/ci/44444444-4444-4444-8444-444444444444/summary.json",
			JSON.stringify({
				version: 1,
				ok: true,
				status: "passed",
				context: { suite: "full", fixtures: false },
				metrics: { quality: { hit: 2 } },
			}),
		);
		await setMtime(invalidShape, "2026-01-04T00:00:00.000Z");

		const privateSummary = await temp.file(
			"test-results/rag-eval/private/55555555-5555-4555-8555-555555555555/summary.json",
			evaluationSummary({ status: "passed" }),
		);
		await setMtime(privateSummary, "2026-01-05T00:00:00.000Z");

		let linkPath: string | null = null;
		try {
			const targetDir = await temp.mkdirp("symlink-target");
			const targetSummary = await temp.file(
				"symlink-target/summary.json",
				evaluationSummary({ status: "passed" }),
			);
			await setMtime(targetSummary, "2026-01-06T00:00:00.000Z");
			const candidateLink = join(
				temp.path,
				"test-results",
				"rag-eval",
				"ci",
				"66666666-6666-4666-8666-666666666666",
			);
			await symlink(
				targetDir,
				candidateLink,
				process.platform === "win32" ? "junction" : "dir",
			);
			linkPath = candidateLink;
		} catch {
			// 受限环境无法创建链接时，其余损坏与私密目录仍覆盖跳过逻辑。
		}

		await withAiDb(async ({ databaseUrl }) => {
			try {
				const { run, json } = runToolJson<AiDoctorJson>(
					"scripts/doctor.ts",
					["--ai", "--json"],
					{
						cwd: temp.path,
						env: cleanEnv({ DATABASE_URL: databaseUrl }),
					},
				);
				expect(run.status).toBe(0);
				expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
				const recent = json.recentEvaluation;
				expect(recent?.runId).toBe(checkedRun);
				expect(recent?.preflight).toBe(true);
				expect(recent?.status).toBe("checked");
				expect(recent?.quality).toBeNull();
				expect(recent?.suite).toBe("smoke");
				expect(recent?.modifiedAt).toBe("2026-01-02T00:00:00.000Z");
				const evaluationCheck = json.checks.find(
					(check) => check.id === "ai_recent_evaluation",
				);
				expect(evaluationCheck?.status).toBe("warn");
				expect(evaluationCheck?.detail).toContain("预检");
				expect(evaluationCheck?.detail).not.toContain("hit=");
			} finally {
				if (linkPath) {
					await (process.platform === "win32"
						? rmdir(linkPath)
						: unlink(linkPath)
					).catch(() => undefined);
				}
			}
		});
	});
});
