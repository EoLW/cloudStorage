import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
	findStep,
	indexOfStepContaining,
	jobsOf,
	loadWorkflow,
	needsList,
	runCommands,
	stepsOf,
} from "./workflow-helpers";

/**
 * CI 工作流契约测试。
 *
 * 工作流是仓库的守卫入口，但 YAML 语义无法靠类型系统守住：聚合检查名、
 * 触发事件、缓存、超时、占位环境值与「不引用 secrets」都可能被一次误改破坏。
 * 这里解析真实工作流文件，把工单 03 的验收条件钉成断言。
 */

describe("verify.yml 聚合检查契约", () => {
	const verify = loadWorkflow("verify.yml");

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

	it("恰好有 changes/e2e-scope/verification/verify/windows 五个 job，且都设置超时", () => {
		const jobs = jobsOf(verify);
		expect(Object.keys(jobs).sort()).toEqual([
			"changes",
			"e2e-scope",
			"verification",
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

	it("聚合 job 名为 verify、if: always() 并依赖全部阻断性上游 job", () => {
		const verifyJob = jobsOf(verify).verify;
		expect(verifyJob).toBeTruthy();
		expect(verifyJob?.name).toBe("verify");
		expect(verifyJob?.if).toBe("always()");
		expect(needsList(verifyJob ?? {}).sort()).toEqual([
			"changes",
			"verification",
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
		for (const name of ["verification", "windows"] as const) {
			const condition = jobs[name]?.if ?? "";
			expect(condition, `${name} 的条件应读取 changes 输出`).toContain(
				"needs.changes.outputs.code",
			);
		}
	});

	it("verification 与 windows 安装依赖前写入占位 .env（varlock codegen 需要）", () => {
		const requiredKeys = [
			"DATABASE_URL",
			"REDIS_URL",
			"BETTER_AUTH_SECRET",
			"STORAGE_ENCRYPTION_KEY",
		];
		for (const jobName of ["verification", "windows"] as const) {
			const steps = stepsOf(verify, jobName);
			const envIndex = indexOfStepContaining(steps, ".env");
			const installIndex = indexOfStepContaining(
				steps,
				"bun install --frozen-lockfile",
			);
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
					JSON.stringify(envStep ?? {}),
					`${jobName} 的 .env 缺少 ${key}`,
				).toContain(key);
			}
		}
	});

	it("verification 运行与本地完全相同的根验证命令，并起 PostgreSQL 服务", () => {
		const job = jobsOf(verify).verification;
		const services = job?.services ?? {};
		const postgres = services.postgres;
		expect(postgres, "缺少 postgres service").toBeTruthy();
		expect(postgres?.image).toMatch(/^pgvector\/pgvector:pg\d+/);
		expect(postgres?.env?.POSTGRES_DB).toBeTruthy();
		expect(postgres?.env?.POSTGRES_PASSWORD).toBeTruthy();
		expect(JSON.stringify(postgres?.env ?? {})).not.toContain("secrets.");
		expect(postgres?.ports?.join(",") ?? "").toContain("5432");

		const commands = runCommands(stepsOf(verify, "verification"));
		const migrateIndex = commands.indexOf("bun run db:migrate");
		const verifyIndex = commands.indexOf("bun run verify");
		expect(migrateIndex, "缺少 db:migrate").toBeGreaterThanOrEqual(0);
		expect(verifyIndex, "缺少 bun run verify").toBeGreaterThanOrEqual(0);
		expect(migrateIndex).toBeLessThan(verifyIndex);
		const step = stepsOf(verify, "verification").find(
			(step) => step.run === "bun run verify",
		);
		expect(step?.env?.DATABASE_URL).toMatch(
			/^\$\{\{ env\.CLOUDSTORAGE_CI_DATABASE_URL \}\}$/,
		);
		expect(step?.env?.TEST_DATABASE_URL).toBeUndefined();
	});

	it("根验证链在构建之后、文档链接之前验证 Worker 产物", () => {
		const source = readFileSync(
			new URL("../../scripts/verify.ts", import.meta.url),
			"utf8",
		);
		const commands = Array.from(
			source.matchAll(/args: \["run", "([^"]+)"\]/g),
			(match) => match[1],
		);
		expect(commands).toEqual([
			"tracker:check",
			"lint",
			"check-types",
			"test",
			"build",
			"test:worker-dist",
			"docs:links",
		]);
	});

	it("verification 不再拆分 lint/类型检查/单测/构建，只调用根验证命令", () => {
		const commands = runCommands(stepsOf(verify, "verification"));
		expect(commands).not.toMatch(/bun run (lint|test|check-types|build)\b/);
	});

	it("windows job 跑在 windows-latest，只跑 lint、类型检查与构建且不连数据库", () => {
		const windowsJob = jobsOf(verify).windows;
		expect(windowsJob?.["runs-on"]).toMatch(/^windows-/);
		expect(windowsJob?.services ?? {}).toEqual({});
		const commands = runCommands(stepsOf(verify, "windows"));
		for (const command of [
			"bun run lint",
			"bun run check-types",
			"bun run build",
		]) {
			expect(commands, `windows 缺少 ${command}`).toContain(command);
		}
		expect(commands).not.toContain("bun run test");
		expect(commands).not.toContain("bun run verify");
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

	it("单测日志写入 test-results/logs 并始终上传 artifact", () => {
		const verification = jobsOf(verify).verification;
		expect(verification?.env?.CLOUDSTORAGE_LOG_DIR).toBe(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions 表达式必须原样保留
			"${{ github.workspace }}/test-results/logs",
		);
		const upload = stepsOf(verify, "verification").find((step) =>
			step.uses?.startsWith("actions/upload-artifact"),
		);
		expect(upload, "verification 缺少日志 artifact 上传").toBeTruthy();
		expect(upload?.if).toBe("always()");
		expect(upload?.with?.path).toBe("test-results/logs");
		expect(upload?.with?.["if-no-files-found"]).toBe("ignore");
	});
});

describe("security.yml 供应链检查契约", () => {
	const security = loadWorkflow("security.yml");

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

	it("审计按高危阻断，并显式忽略 xlsx@0.18.5 的两个已知基线告警", () => {
		const commands = runCommands(stepsOf(security, "audit"));
		expect(commands).toContain("bun audit --audit-level=high");
		expect(commands).toContain("--ignore=GHSA-4r6h-8v6p-xvw6");
		expect(commands).toContain("--ignore=GHSA-5pgg-2g8v-p4x9");
		expect(security.raw).toContain("xlsx@0.18.5");
		expect(security.raw).toContain("已知基线");
		expect(security.raw).toContain("升级另开工单");
	});

	it("knip 只作提示、不阻断合并，并固定版本", () => {
		const knip = jobsOf(security).knip;
		expect(knip).toBeTruthy();
		// 结论只提示：报告步骤允许失败，job 本身保持成功，避免 PR 上出现红色失败检查。
		const reportStep = findStep(stepsOf(security, "knip"), (step) =>
			(step.run ?? "").includes("bunx knip"),
		);
		expect(reportStep?.["continue-on-error"]).toBe(true);
		expect(runCommands(stepsOf(security, "knip"))).toContain(
			"bunx knip@6.54.0",
		);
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
