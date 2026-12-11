import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { REPO_ROOT } from "./harness";

/**
 * CI 工作流契约测试。
 *
 * 工作流是仓库的守卫入口，但 YAML 语义无法靠类型系统守住：聚合检查名、
 * 触发事件、缓存、超时、占位环境值与「不引用 secrets」都可能被一次误改破坏。
 * 这里解析真实工作流文件，把工单 03 的验收条件钉成断言。
 */

const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");

interface WorkflowStep {
	name?: string;
	uses?: string;
	run?: string;
	shell?: string;
	if?: string;
	env?: Record<string, string>;
	with?: Record<string, unknown>;
	"continue-on-error"?: boolean;
}

interface WorkflowService {
	image?: string;
	env?: Record<string, string>;
	ports?: string[];
	options?: string;
}

interface WorkflowJob {
	name?: string;
	if?: string;
	needs?: string[] | string;
	"runs-on"?: string;
	"timeout-minutes"?: number;
	"continue-on-error"?: boolean;
	permissions?: Record<string, string>;
	env?: Record<string, string>;
	concurrency?: { group?: string; "cancel-in-progress"?: boolean };
	services?: Record<string, WorkflowService>;
	steps?: WorkflowStep[];
}

interface Workflow {
	name?: string;
	on?: Record<string, unknown>;
	permissions?: Record<string, string>;
	concurrency?: { group?: string; "cancel-in-progress"?: boolean };
	env?: Record<string, string>;
	jobs?: Record<string, WorkflowJob>;
}

interface LoadedWorkflow {
	file: string;
	raw: string;
	workflow: Workflow;
}

function load(file: string): LoadedWorkflow {
	const path = join(WORKFLOWS_DIR, file);
	const raw = readFileSync(path, "utf8");
	const workflow = parse(raw) as Workflow;
	return { file, raw, workflow };
}

function jobsOf(loaded: LoadedWorkflow): Record<string, WorkflowJob> {
	const jobs = loaded.workflow.jobs;
	if (!jobs) {
		throw new Error(`${loaded.file} 没有 jobs`);
	}
	return jobs;
}

function stepsOf(loaded: LoadedWorkflow, jobName: string): WorkflowStep[] {
	const job = jobsOf(loaded)[jobName];
	if (!job) {
		throw new Error(`${loaded.file} 缺少 job：${jobName}`);
	}
	return job.steps ?? [];
}

/** 一个步骤的可搜索文本：run 命令、uses 引用与 with 参数。 */
function stepText(step: WorkflowStep): string {
	return [step.run, step.uses, JSON.stringify(step.with ?? {})]
		.filter(Boolean)
		.join("\n");
}

/** 找到第一个包含指定文本的步骤下标；找不到返回 -1。 */
function findStep(steps: readonly WorkflowStep[], needle: string): number {
	return steps.findIndex((step) => stepText(step).includes(needle));
}

function runCommands(steps: readonly WorkflowStep[]): string {
	return steps
		.map((step) => step.run ?? "")
		.filter(Boolean)
		.join("\n");
}

function needsList(job: WorkflowJob): string[] {
	const needs = job.needs;
	if (!needs) return [];
	return Array.isArray(needs) ? needs : [needs];
}

describe("verify.yml 聚合检查契约", () => {
	const verify = load("verify.yml");

	it("在 pull_request、push main 与 workflow_dispatch 上触发", () => {
		const on = verify.workflow.on;
		expect(on).toBeTruthy();
		expect(Object.keys(on ?? {})).toEqual(
			expect.arrayContaining(["pull_request", "push", "workflow_dispatch"]),
		);
		const push = (on?.push ?? {}) as { branches?: string[] };
		expect(push.branches).toContain("main");
	});

	it("按 PR 号并发并自动取消被覆盖的运行", () => {
		const concurrency = verify.workflow.concurrency;
		expect(concurrency).toBeTruthy();
		expect(concurrency?.["cancel-in-progress"]).toBe(true);
		const group = concurrency?.group ?? "";
		expect(group).toContain("github.event.pull_request.number");
		expect(group).toContain("github.ref");
	});

	it("恰好有 changes/e2e-scope/static/unit/windows/verify 六个 job，且都设置超时", () => {
		const jobs = jobsOf(verify);
		expect(Object.keys(jobs).sort()).toEqual([
			"changes",
			"e2e-scope",
			"static",
			"unit",
			"verify",
			"windows",
		]);
		for (const [name, job] of Object.entries(jobs)) {
			expect(
				typeof job["timeout-minutes"],
				`${name} 缺少 timeout-minutes`,
			).toBe("number");
			expect(job["timeout-minutes"] ?? 0, `${name} 超时过小`).toBeGreaterThan(
				0,
			);
			expect(job["runs-on"], `${name} 缺少 runs-on`).toBeTruthy();
		}
	});

	it("聚合 job 名为 verify、if: always() 并依赖全部上游 job", () => {
		const verifyJob = jobsOf(verify).verify;
		expect(verifyJob).toBeTruthy();
		expect(verifyJob?.name).toBe("verify");
		expect(verifyJob?.if).toBe("always()");
		expect(needsList(verifyJob ?? {}).sort()).toEqual([
			"changes",
			"static",
			"unit",
			"windows",
		]);
	});

	it("e2e-scope 是 PR 专属的提示性结论，不进入聚合 verify 的失败判定", () => {
		const jobs = jobsOf(verify);
		const scopeJob = jobs["e2e-scope"];
		expect(scopeJob).toBeTruthy();
		expect(scopeJob?.name).toBe("E2E 范围判定");
		expect(scopeJob?.if ?? "").toContain("pull_request");
		expect(scopeJob?.["continue-on-error"]).toBe(true);
		expect(needsList(jobs.verify ?? {})).not.toContain("e2e-scope");

		const steps = stepsOf(verify, "e2e-scope");
		const commands = runCommands(steps);
		expect(commands).toContain("e2e-scope.ts");
		expect(commands).toContain("--base");
		expect(commands).toContain("GITHUB_STEP_SUMMARY");
		const checkout = steps.find((step) =>
			step.uses?.startsWith("actions/checkout"),
		);
		expect(checkout?.with?.["fetch-depth"]).toBe(0);
	});

	it("聚合 job 把 skipped 视为通过、failure/cancelled 视为失败", () => {
		const aggregate = runCommands(stepsOf(verify, "verify"));
		expect(aggregate).toContain("skipped");
		expect(aggregate).toMatch(/failure|cancelled/);
		expect(aggregate).toContain("exit 1");
	});

	it("代码 job 仅在非纯文档改动时运行", () => {
		const jobs = jobsOf(verify);
		for (const name of ["static", "unit", "windows"] as const) {
			const condition = jobs[name]?.if ?? "";
			expect(condition, `${name} 的条件应读取 changes 输出`).toContain(
				"needs.changes.outputs.code",
			);
		}
	});

	it("安装依赖前写入占位 .env（varlock codegen 需要）", () => {
		const requiredKeys = [
			"DATABASE_URL",
			"REDIS_URL",
			"BETTER_AUTH_SECRET",
			"STORAGE_ENCRYPTION_KEY",
		];
		for (const jobName of ["static", "unit", "windows"] as const) {
			const steps = stepsOf(verify, jobName);
			const envIndex = findStep(steps, ".env");
			const installIndex = findStep(steps, "bun install --frozen-lockfile");
			expect(envIndex, `${jobName} 缺少写 .env 的步骤`).toBeGreaterThanOrEqual(
				0,
			);
			expect(
				installIndex,
				`${jobName} 缺少 bun install`,
			).toBeGreaterThanOrEqual(0);
			expect(envIndex, `${jobName} 必须先写 .env 再安装依赖`).toBeLessThan(
				installIndex,
			);
			const envStep = steps[envIndex];
			for (const key of requiredKeys) {
				expect(
					stepText(envStep ?? {}),
					`${jobName} 的 .env 缺少 ${key}`,
				).toContain(key);
			}
		}
	});

	it("static 与 windows 运行与本地相同的 lint、类型检查与构建命令", () => {
		for (const jobName of ["static", "windows"] as const) {
			const commands = runCommands(stepsOf(verify, jobName));
			for (const command of [
				"bun run lint",
				"bun run check-types",
				"bun run build",
			]) {
				expect(commands, `${jobName} 缺少 ${command}`).toContain(command);
			}
		}
	});

	it("windows job 跑在 windows-latest，且不连数据库", () => {
		const windowsJob = jobsOf(verify).windows;
		expect(windowsJob?.["runs-on"]).toMatch(/^windows-/);
		expect(windowsJob?.services ?? {}).toEqual({});
		const commands = runCommands(stepsOf(verify, "windows"));
		expect(commands).not.toContain("bun run test");
		expect(commands).not.toContain("bun run db:migrate");
	});

	it("windows job 的 bash 步骤显式声明 shell: bash", () => {
		const steps = stepsOf(verify, "windows");
		const bashSteps = steps.filter(
			(step) => typeof step.run === "string" && step.run.includes("\n"),
		);
		expect(bashSteps.length).toBeGreaterThan(0);
		for (const step of bashSteps) {
			expect(step.shell, `步骤缺少 shell: ${step.name ?? "未命名"}`).toBe(
				"bash",
			);
		}
	});

	it("unit job 起固定口令的 PostgreSQL 服务并先迁移再跑单测", () => {
		const unit = jobsOf(verify).unit;
		const services = unit?.services ?? {};
		const postgres = services.postgres;
		expect(postgres).toBeTruthy();
		expect(postgres?.image).toMatch(/^postgres:\d/);
		expect(postgres?.env?.POSTGRES_DB).toBeTruthy();
		expect(postgres?.env?.POSTGRES_PASSWORD).toBeTruthy();
		expect(JSON.stringify(postgres?.env ?? {})).not.toContain("secrets.");
		expect(postgres?.ports?.join(",") ?? "").toContain("5432");

		const commands = runCommands(stepsOf(verify, "unit"));
		const migrateIndex = commands.indexOf("bun run db:migrate");
		const testIndex = commands.indexOf("bun run test");
		expect(migrateIndex, "unit 缺少 db:migrate").toBeGreaterThanOrEqual(0);
		expect(testIndex, "unit 缺少 bun run test").toBeGreaterThanOrEqual(0);
		expect(migrateIndex).toBeLessThan(testIndex);
	});

	it("缓存 Bun 安装缓存、.turbo 与 .next/cache", () => {
		const serialized = JSON.stringify(verify.workflow);
		expect(serialized).toContain(".turbo");
		expect(serialized).toContain(".next/cache");
		expect(serialized).toContain("~/.bun/install/cache");
	});

	it("固定 Bun 1.4.5，且不引用 secrets、不引入 Docker 构建", () => {
		expect(verify.raw).not.toContain("secrets.");
		expect(verify.raw).not.toContain("docker build");
		const bunSteps = Object.values(jobsOf(verify))
			.flatMap((job) => job.steps ?? [])
			.filter((step) => step.uses?.startsWith("oven-sh/setup-bun"));
		expect(bunSteps.length).toBeGreaterThan(0);
		for (const step of bunSteps) {
			expect(step.with?.["bun-version"]).toBe("1.4.5");
		}
	});

	it("单元测试日志写入 test-results/logs 并始终上传 artifact", () => {
		const unit = jobsOf(verify).unit;
		expect(unit?.env?.CLOUDSTORAGE_LOG_DIR).toBe(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions 表达式必须原样保留
			"${{ github.workspace }}/test-results/logs",
		);
		const upload = stepsOf(verify, "unit").find((step) =>
			step.uses?.startsWith("actions/upload-artifact"),
		);
		expect(upload, "unit 缺少日志 artifact 上传").toBeTruthy();
		expect(upload?.if).toBe("always()");
		expect(upload?.with?.path).toBe("test-results/logs");
		expect(upload?.with?.["if-no-files-found"]).toBe("ignore");
	});
});

describe("security.yml 供应链检查契约", () => {
	const security = load("security.yml");

	it("在 PR、push main 与手动触发时运行", () => {
		const on = security.workflow.on;
		expect(on).toBeTruthy();
		expect(Object.keys(on ?? {})).toEqual(
			expect.arrayContaining(["pull_request", "push", "workflow_dispatch"]),
		);
		const push = (on?.push ?? {}) as { branches?: string[] };
		expect(push.branches).toContain("main");
	});

	it("每个 job 都有超时，并配置取消策略", () => {
		const concurrency = security.workflow.concurrency;
		expect(concurrency?.["cancel-in-progress"]).toBe(true);
		for (const [name, job] of Object.entries(jobsOf(security))) {
			expect(
				typeof job["timeout-minutes"],
				`${name} 缺少 timeout-minutes`,
			).toBe("number");
		}
	});

	it("包含依赖审计、锁文件漂移、gitleaks、actionlint 与 CodeQL 检查", () => {
		const jobs = jobsOf(security);
		const names = Object.keys(jobs);
		expect(names).toEqual(
			expect.arrayContaining([
				"audit",
				"lockfile",
				"gitleaks",
				"actionlint",
				"codeql",
			]),
		);

		expect(runCommands(stepsOf(security, "audit"))).toContain("bun audit");
		expect(runCommands(stepsOf(security, "lockfile"))).toContain(
			"bun install --frozen-lockfile",
		);
		expect(runCommands(stepsOf(security, "gitleaks"))).toContain("gitleaks");
		expect(JSON.stringify(stepsOf(security, "actionlint"))).toContain(
			"actionlint",
		);

		const codeqlSteps = stepsOf(security, "codeql");
		const init = codeqlSteps.find((step) =>
			step.uses?.includes("github/codeql-action/init"),
		);
		expect(init?.with?.languages).toBe("actions");
		expect(JSON.stringify(codeqlSteps)).toContain(
			"github/codeql-action/analyze",
		);
	});

	it("审计使用可执行的严重级别阈值", () => {
		const commands = runCommands(stepsOf(security, "audit"));
		expect(commands).toContain("--audit-level=");
	});

	it("knip 只作提示，不阻断合并", () => {
		const knip = jobsOf(security).knip;
		expect(knip).toBeTruthy();
		expect(knip?.["continue-on-error"]).toBe(true);
		expect(runCommands(stepsOf(security, "knip"))).toContain("knip");
	});

	it("不引用 secrets，且固定 Bun 1.4.5", () => {
		expect(security.raw).not.toContain("secrets.");
		const bunSteps = Object.values(jobsOf(security))
			.flatMap((job) => job.steps ?? [])
			.filter((step) => step.uses?.startsWith("oven-sh/setup-bun"));
		for (const step of bunSteps) {
			expect(step.with?.["bun-version"]).toBe("1.4.5");
		}
	});
});
