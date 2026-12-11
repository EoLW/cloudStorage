import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { REPO_ROOT } from "./harness";

/**
 * E2E 证据硬门禁的工作流契约测试。
 *
 * 工作流的 YAML 语义无法靠类型系统守住：必需检查名、无 paths 过滤、
 * check run 的创建/回写、真实栈服务、artifact 与失败兜底都可能被一次误改破坏。
 * 这里解析真实工作流文件，把工单 06 的验收条件钉成断言。
 */

const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");

interface WorkflowStep {
	id?: string;
	name?: string;
	uses?: string;
	run?: string;
	shell?: string;
	if?: string;
	env?: Record<string, string>;
	with?: Record<string, unknown>;
}

interface WorkflowService {
	image?: string;
	env?: Record<string, string>;
	ports?: string[];
	options?: string;
}

interface WorkflowJob {
	name?: string;
	uses?: string;
	with?: Record<string, unknown>;
	if?: string;
	needs?: string[] | string;
	"runs-on"?: string;
	"timeout-minutes"?: number;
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
	const raw = readFileSync(join(WORKFLOWS_DIR, file), "utf8");
	return { file, raw, workflow: parse(raw) as Workflow };
}

function jobsOf(loaded: LoadedWorkflow): Record<string, WorkflowJob> {
	const jobs = loaded.workflow.jobs;
	if (!jobs) throw new Error(`${loaded.file} 没有 jobs`);
	return jobs;
}

function stepsOf(loaded: LoadedWorkflow, jobName: string): WorkflowStep[] {
	const job = jobsOf(loaded)[jobName];
	if (!job) throw new Error(`${loaded.file} 缺少 job：${jobName}`);
	return job.steps ?? [];
}

function allSteps(loaded: LoadedWorkflow): WorkflowStep[] {
	return Object.values(jobsOf(loaded)).flatMap((job) => job.steps ?? []);
}

function runCommands(steps: readonly WorkflowStep[]): string {
	return steps
		.map((step) => step.run ?? "")
		.filter(Boolean)
		.join("\n");
}

function allRunCommands(loaded: LoadedWorkflow): string {
	return runCommands(allSteps(loaded));
}

function findStep(
	steps: readonly WorkflowStep[],
	predicate: (step: WorkflowStep) => boolean,
): WorkflowStep | undefined {
	return steps.find(predicate);
}

function inputSchemas(
	workflow: Workflow,
	trigger: "workflow_dispatch" | "workflow_call",
): Record<string, { required?: boolean; type?: string }> {
	const config = workflow.on?.[trigger] as
		| { inputs?: Record<string, { required?: boolean; type?: string }> }
		| undefined;
	return config?.inputs ?? {};
}

describe("e2e-evidence.yml 证据门契约", () => {
	const evidence = load("e2e-evidence.yml");
	const pullRequest = evidence.workflow.on?.pull_request as
		| Record<string, unknown>
		| undefined;

	it("在 PR 生命周期事件上触发，且没有任何 paths 过滤", () => {
		expect(pullRequest).toBeTruthy();
		expect(pullRequest?.types).toEqual(
			expect.arrayContaining([
				"opened",
				"synchronize",
				"reopened",
				"ready_for_review",
			]),
		);
		// 新提交必须重新评估，所以不能按变更路径跳过整个工作流。
		expect(pullRequest).not.toHaveProperty("paths");
		expect(pullRequest).not.toHaveProperty("paths-ignore");
		expect(evidence.raw).not.toMatch(/^\s*paths(-ignore)?:/m);
	});

	it("权限覆盖 checks/actions 写入，且不引用 secrets", () => {
		expect(evidence.workflow.permissions).toMatchObject({
			contents: "read",
			"pull-requests": "read",
			checks: "write",
			actions: "write",
		});
		expect(evidence.raw).not.toContain("secrets.");
	});

	it("按 PR 号并发取消旧运行，每个 job 都有超时", () => {
		const concurrency = evidence.workflow.concurrency;
		expect(concurrency?.["cancel-in-progress"]).toBe(true);
		expect(concurrency?.group ?? "").toContain(
			"github.event.pull_request.number",
		);
		for (const [name, job] of Object.entries(jobsOf(evidence))) {
			expect(
				typeof job["timeout-minutes"],
				`${name} 缺少 timeout-minutes`,
			).toBe("number");
			expect(job["runs-on"], `${name} 缺少 runs-on`).toBeTruthy();
		}
	});

	it("job 名不是 e2e-evidence，但会创建同名 check run", () => {
		const jobs = jobsOf(evidence);
		expect(Object.keys(jobs)).toContain("scope");
		expect(Object.keys(jobs)).not.toContain("e2e-evidence");
		expect(Object.values(jobs).map((job) => job.name ?? "")).not.toContain(
			"e2e-evidence",
		);
		const commands = allRunCommands(evidence);
		expect(commands).toContain("check-runs");
		expect(JSON.stringify(jobs)).toContain("e2e-evidence");
	});

	it("用 e2e:scope --base 判定范围并写入 step summary", () => {
		const steps = stepsOf(evidence, "scope");
		const commands = runCommands(steps);
		expect(commands).toContain("bun run e2e:scope");
		expect(commands).toContain("--base");
		expect(commands).toContain("GITHUB_STEP_SUMMARY");
		const scopeStep = steps.find((step) => step.id === "scope");
		expect(scopeStep?.id).toBe("scope");
		const checkout = steps.find((step) =>
			step.uses?.startsWith("actions/checkout"),
		);
		expect(checkout?.with?.["fetch-depth"]).toBe(0);
	});

	it("mode=none 时直接创建 success 的 e2e-evidence，不再触发 E2E", () => {
		const steps = stepsOf(evidence, "scope");
		const noneStep = findStep(
			steps,
			(step) =>
				(step.name ?? "").includes("不需要 E2E") &&
				(step.run ?? "").includes("check-runs"),
		);
		expect(noneStep, "缺少 mode=none 的检查创建步骤").toBeTruthy();
		expect(noneStep?.if ?? "").toContain("'none'");
		expect(noneStep?.run ?? "").toContain('conclusion: "success"');
		expect(noneStep?.run ?? "").not.toContain("gh workflow run");
	});

	it("mode=subset/all 时创建 in_progress 检查并 dispatch e2e.yml", () => {
		const steps = stepsOf(evidence, "scope");
		const neededStep = findStep(
			steps,
			(step) =>
				(step.name ?? "").includes("需要 E2E") &&
				(step.run ?? "").includes("gh workflow run"),
		);
		expect(neededStep, "缺少 dispatch e2e.yml 的步骤").toBeTruthy();
		expect(neededStep?.if ?? "").toContain("'none'");
		const run = neededStep?.run ?? "";
		expect(run).toContain('status: "in_progress"');
		expect(run).toContain("gh workflow run e2e.yml");
		expect(run).toContain("check_run_id");
		expect(run).toContain("segments");
	});

	it("dispatch 失败时把检查置为 failure 并给出手动兜底命令", () => {
		const steps = stepsOf(evidence, "scope");
		const neededStep = findStep(
			steps,
			(step) =>
				(step.name ?? "").includes("需要 E2E") &&
				(step.run ?? "").includes("gh workflow run e2e.yml"),
		);
		const run = neededStep?.run ?? "";
		expect(run).toContain('conclusion: "failure"');
		expect(run).toContain("::error::");
		expect(run).toContain("手动兜底");
		expect(run).toContain("gh workflow run e2e.yml");
	});

	it("fork PR 明确说明无写权限并给出手动兜底", () => {
		const serialized = JSON.stringify(jobsOf(evidence));
		expect(serialized).toContain("head.repo.full_name");
		expect(serialized).toContain("github.repository");
		expect(evidence.raw).toContain("fork PR");
		expect(evidence.raw).toContain("::error::");
	});
});

describe("e2e.yml 真实栈契约", () => {
	const e2e = load("e2e.yml");
	const job = jobsOf(e2e).e2e;

	it("支持 workflow_dispatch 与 workflow_call，sha/segments 必填", () => {
		const on = e2e.workflow.on ?? {};
		expect(Object.keys(on)).toEqual(
			expect.arrayContaining(["workflow_dispatch", "workflow_call"]),
		);
		for (const trigger of ["workflow_dispatch", "workflow_call"] as const) {
			const inputs = inputSchemas(e2e.workflow, trigger);
			expect(inputs.sha?.required, `${trigger} 的 sha 必填`).toBe(true);
			expect(inputs.segments?.required, `${trigger} 的 segments 必填`).toBe(
				true,
			);
			expect(inputs.check_run_id, `${trigger} 缺少 check_run_id`).toBeTruthy();
			expect(inputs.pr_number, `${trigger} 缺少 pr_number`).toBeTruthy();
			expect(inputs.check_run_id?.required ?? false).toBe(false);
			expect(inputs.pr_number?.required ?? false).toBe(false);
		}
	});

	it("起 postgres:17 与 redis:7 服务，使用固定占位口令", () => {
		const services = job?.services ?? {};
		const postgres = services.postgres;
		const redis = services.redis;
		expect(postgres, "缺少 postgres service").toBeTruthy();
		expect(postgres?.image).toBe("postgres:17-alpine");
		expect(postgres?.env?.POSTGRES_DB).toBeTruthy();
		expect(postgres?.env?.POSTGRES_PASSWORD).toBeTruthy();
		expect(postgres?.ports?.join(",") ?? "").toContain("5432");
		expect(redis, "缺少 redis service").toBeTruthy();
		expect(redis?.image).toBe("redis:7-alpine");
		expect(redis?.ports?.join(",") ?? "").toContain("6379");
		expect(JSON.stringify(services)).not.toContain("secrets.");
	});

	it("先迁移、再后台启动真实栈、最后运行映射出的段落", () => {
		const commands = runCommands(stepsOf(e2e, "e2e"));
		const migrateIndex = commands.indexOf("bun run db:migrate");
		const devIndex = commands.indexOf("bun run dev");
		const verifyIndex = commands.indexOf("bun run verify:e2e");
		expect(migrateIndex, "缺少 db:migrate").toBeGreaterThanOrEqual(0);
		expect(devIndex, "缺少后台启动 bun run dev").toBeGreaterThanOrEqual(0);
		expect(verifyIndex, "缺少 verify:e2e").toBeGreaterThanOrEqual(0);
		expect(migrateIndex).toBeLessThan(devIndex);
		expect(devIndex).toBeLessThan(verifyIndex);
		expect(commands).toContain("bun install --frozen-lockfile");
		expect(commands).toContain("playwright install");
		expect(commands).toContain("nohup bun run dev");
		// 真实栈需要默认创始人，E2E reset 才能重置密码。
		const installIndex = commands.indexOf("bun run setup -- install");
		expect(installIndex, "缺少默认创始人初始化").toBeGreaterThanOrEqual(0);
		expect(migrateIndex).toBeLessThan(installIndex);
		expect(installIndex).toBeLessThan(devIndex);
	});

	it("轮询 API /health 与 Web 首页，最多 180 秒", () => {
		const commands = runCommands(stepsOf(e2e, "e2e"));
		expect(commands).toContain("127.0.0.1:3000/health");
		expect(commands).toContain("127.0.0.1:3001/");
		expect(commands).toContain("180");
	});

	it("检出 inputs.sha，写出占位 .env 并固定 Bun 1.4.5", () => {
		const steps = stepsOf(e2e, "e2e");
		const checkout = steps.find((step) =>
			step.uses?.startsWith("actions/checkout"),
		);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions 表达式必须原样保留
		expect(checkout?.with?.ref).toBe("${{ inputs.sha }}");
		const envStep = findStep(steps, (step) =>
			(step.run ?? "").includes(".env"),
		);
		expect(envStep, "缺少写占位 .env 的步骤").toBeTruthy();
		for (const key of [
			"DATABASE_URL",
			"REDIS_URL",
			"BETTER_AUTH_SECRET",
			"STORAGE_ENCRYPTION_KEY",
		]) {
			expect(envStep?.run ?? "").toContain(key);
		}
		const bunStep = steps.find((step) =>
			step.uses?.startsWith("oven-sh/setup-bun"),
		);
		expect(bunStep?.with?.["bun-version"]).toBe("1.4.5");
	});

	it("始终上传 test-results 与 playwright-report artifact", () => {
		const upload = stepsOf(e2e, "e2e").find((step) =>
			step.uses?.startsWith("actions/upload-artifact"),
		);
		expect(upload, "缺少 artifact 上传").toBeTruthy();
		expect(upload?.if).toBe("always()");
		const path = String(upload?.with?.path ?? "");
		expect(path).toContain("test-results/**");
		expect(path).toContain("playwright-report/**");
		expect(upload?.with?.name).toBe("e2e-evidence-results");
		expect(upload?.with?.["if-no-files-found"]).toBe("ignore");
	});

	it("失败时打印日志目录与尾部，便于无 artifact 时排查", () => {
		const logStep = findStep(
			stepsOf(e2e, "e2e"),
			(step) => step.if === "failure()" && (step.run ?? "").includes("tail -n"),
		);
		expect(logStep, "缺少失败时的日志打印步骤").toBeTruthy();
		expect(logStep?.run ?? "").toContain("test-results/logs");
	});

	it("结束时回写固定名称 e2e-evidence，PATCH 已有检查或新建", () => {
		const writeback = findStep(
			stepsOf(e2e, "e2e"),
			(step) =>
				step.if === "always()" &&
				(step.run ?? "").includes("check-runs") &&
				(step.run ?? "").includes("e2e-evidence"),
		);
		expect(writeback, "缺少 check run 回写步骤").toBeTruthy();
		const run = writeback?.run ?? "";
		expect(run).toContain("--method PATCH");
		expect(run).toContain("--method POST");
		expect(run).toContain('status: "completed"');
		expect(run).toContain("手动重跑");
		expect(run).toContain("gh workflow run e2e.yml");
	});

	it("权限为 contents/actions read + checks write，且不引用 secrets", () => {
		expect(e2e.workflow.permissions).toMatchObject({
			contents: "read",
			actions: "read",
			checks: "write",
		});
		expect(e2e.raw).not.toContain("secrets.");
		for (const [name, value] of Object.entries(jobsOf(e2e))) {
			expect(
				typeof value["timeout-minutes"],
				`${name} 缺少 timeout-minutes`,
			).toBe("number");
		}
	});
});

describe("nightly-e2e.yml 夜间全量契约", () => {
	const nightly = load("nightly-e2e.yml");
	const on = nightly.workflow.on ?? {};

	it("UTC 18:00（北京时间 02:00）定时并支持手动触发", () => {
		expect(Object.keys(on)).toEqual(
			expect.arrayContaining(["schedule", "workflow_dispatch"]),
		);
		const schedule = on.schedule as { cron?: string }[] | undefined;
		expect(schedule?.map((entry) => entry.cron)).toContain("0 18 * * *");
	});

	it("复用 e2e.yml 跑全量，并授予 checks 回写权限", () => {
		const job = jobsOf(nightly).e2e;
		expect(job?.uses).toBe("./.github/workflows/e2e.yml");
		expect(job?.with?.segments).toBe("all");
		// biome-ignore lint/suspicious/noTemplateCurlyInString: GitHub Actions 表达式必须原样保留
		expect(job?.with?.sha).toBe("${{ github.sha }}");
		expect(job?.permissions?.checks).toBe("write");
	});

	it("失败时用 gh issue create 建 needs-triage issue，正文含运行、artifact 与日志尾部", () => {
		const report = jobsOf(nightly)["report-failure"];
		expect(report, "缺少失败 issue job").toBeTruthy();
		expect(report?.needs).toBe("e2e");
		expect(report?.if ?? "").toContain("failure()");
		expect(report?.permissions?.issues).toBe("write");
		const commands = runCommands(stepsOf(nightly, "report-failure"));
		expect(commands).toContain("gh issue create");
		expect(commands).toContain("needs-triage");
		expect(commands).toContain("artifact");
		expect(commands).toContain("tail -n");
		expect(nightly.raw).toContain("github.server_url");
	});

	it("耗时 job 有超时（复用工作流调用 job 的超时在被调用方），且不引用 secrets", () => {
		for (const [name, job] of Object.entries(jobsOf(nightly))) {
			// GitHub 不允许在复用工作流调用 job 上设置 timeout-minutes；
			// 实际超时由 e2e.yml 的 e2e job（45 分钟）负责。
			if (job.uses) {
				expect(job.uses).toBe("./.github/workflows/e2e.yml");
				continue;
			}
			expect(
				typeof job["timeout-minutes"],
				`${name} 缺少 timeout-minutes`,
			).toBe("number");
		}
		expect(nightly.raw).not.toContain("secrets.");
		expect(nightly.workflow.permissions).toMatchObject({ issues: "write" });
	});
});

describe("playwright.config.ts 重试与报告契约", () => {
	const source = readFileSync(join(REPO_ROOT, "playwright.config.ts"), "utf8");

	it("本地不重试、CI 重试一次", () => {
		expect(source).toContain("retries: process.env.CI ? 1 : 0");
	});

	it("CI 增加 json 与 html 报告，本地保持 list", () => {
		expect(source).toContain("test-results/e2e-report.json");
		expect(source).toContain("playwright-report");
		expect(source).toContain('open: "never"');
		expect(source).toContain('[["list"]]');
	});

	it("保留 trace 与失败截图", () => {
		expect(source).toContain('trace: "retain-on-failure"');
		expect(source).toContain('screenshot: "only-on-failure"');
	});
});
