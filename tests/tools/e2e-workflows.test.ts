import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { REPO_ROOT } from "./harness";
import {
	allRunCommands,
	findStep,
	indexOfStepContaining,
	inputSchemas,
	jobsOf,
	loadWorkflow,
	runCommands,
	stepsOf,
} from "./workflow-helpers";

/**
 * E2E 证据硬门禁的工作流契约测试。
 *
 * 工作流的 YAML 语义无法靠类型系统守住：必需检查名、无 paths 过滤、
 * 复用工作流调用、check run 的创建/回写、真实栈服务、artifact 与失败兜底都可能被
 * 一次误改破坏。这里解析真实工作流文件，把验收条件钉成断言。
 */

describe("e2e-evidence.yml 证据门契约", () => {
	const evidence = loadWorkflow("e2e-evidence.yml");
	const pullRequest = evidence.workflow.on?.pull_request as
		| Record<string, unknown>
		| undefined;
	const jobs = jobsOf(evidence);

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
		expect(pullRequest).not.toHaveProperty("paths");
		expect(pullRequest).not.toHaveProperty("paths-ignore");
		expect(evidence.raw).not.toMatch(/^\s*paths(-ignore)?:/m);
	});

	it("判定 job 只读，写权限只给不检出代码的 job", () => {
		expect(evidence.workflow.permissions).toMatchObject({
			contents: "read",
			"pull-requests": "read",
		});
		expect(evidence.workflow.permissions).not.toHaveProperty("checks");
		expect(jobs.scope?.permissions).toBeUndefined();
		expect(jobs.prepare?.permissions).toMatchObject({ checks: "write" });
		expect(jobs.finalize?.permissions).toMatchObject({ checks: "write" });
		expect(evidence.raw).not.toContain("secrets.");
	});

	it("按 PR 号并发取消旧运行；非复用工作流的 job 都有超时与 runs-on", () => {
		const concurrency = evidence.workflow.concurrency;
		expect(concurrency?.["cancel-in-progress"]).toBe(true);
		expect(concurrency?.group ?? "").toContain(
			"github.event.pull_request.number",
		);
		for (const [name, job] of Object.entries(jobs)) {
			if (job.uses) continue;
			expect(
				typeof job["timeout-minutes"],
				`${name} 缺少 timeout-minutes`,
			).toBe("number");
			expect(job["runs-on"], `${name} 缺少 runs-on`).toBeTruthy();
		}
	});

	it("job 名不是 e2e-evidence，但会在同一 SHA 上创建同名 check run", () => {
		expect(Object.keys(jobs)).toEqual(
			expect.arrayContaining(["scope", "prepare", "e2e", "finalize"]),
		);
		expect(Object.keys(jobs)).not.toContain("e2e-evidence");
		expect(Object.values(jobs).map((job) => job.name ?? "")).not.toContain(
			"e2e-evidence",
		);
		expect(allRunCommands(evidence)).toContain("check-runs");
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

	it("创建新证据前把同一 SHA 上遗留的 pending 检查置为 neutral", () => {
		const steps = stepsOf(evidence, "prepare");
		const prepareIndex = indexOfStepContaining(
			steps,
			"e2e-evidence&per_page=100",
		);
		expect(
			prepareIndex,
			"缺少清理同一 SHA 上遗留 pending 检查的步骤",
		).toBeGreaterThanOrEqual(0);
		const run = steps[prepareIndex]?.run ?? "";
		expect(run).toContain("check-runs");
		expect(run).toContain("in_progress");
		expect(run).toContain("queued");
		expect(run).toContain("neutral");
		expect(run).toContain("--method PATCH");
		expect(run).toContain("新提交");

		const cleanupAt = run.indexOf("e2e-evidence&per_page=100");
		const createAt = run.indexOf('status: "in_progress"');
		expect(cleanupAt).toBeGreaterThanOrEqual(0);
		expect(createAt).toBeGreaterThanOrEqual(0);
		expect(cleanupAt).toBeLessThan(createAt);
	});

	it("mode=none 时创建 success 检查，mode=subset/all 时创建 in_progress 检查", () => {
		const run = stepsOf(evidence, "prepare")[0]?.run ?? "";
		expect(run).toContain('conclusion: "success"');
		expect(run).toContain('status: "in_progress"');
		expect(run).toContain('"needed=false"');
		expect(run).toContain('"needed=true"');
		expect(run).toContain("check_id");
	});

	it("用本地复用工作流跑真实栈，而不是 workflow_dispatch 触发", () => {
		expect(jobs.e2e?.uses).toBe("./.github/workflows/e2e.yml");
		expect(jobs.e2e?.needs).toEqual(
			expect.arrayContaining(["scope", "prepare"]),
		);
		expect(jobs.e2e?.if ?? "").toContain("needed");
		expect(jobs.e2e?.permissions).toMatchObject({ contents: "read" });
		expect(jobs.e2e?.permissions).not.toHaveProperty("checks");
		const withInputs = jobs.e2e?.with ?? {};
		expect(withInputs.segments).toBeTruthy();
		expect(withInputs).not.toHaveProperty("sha");
		expect(withInputs).not.toHaveProperty("check_run_id");
		expect(runCommands(stepsOf(evidence, "prepare"))).not.toContain(
			"gh workflow run",
		);
		expect(runCommands(stepsOf(evidence, "scope"))).not.toContain(
			"gh workflow run",
		);
	});

	it("由 finalize 依据复用工作流结果回写 success/failure", () => {
		expect(jobs.finalize?.needs).toEqual(
			expect.arrayContaining(["scope", "prepare", "e2e"]),
		);
		expect(jobs.finalize?.if ?? "").toContain("always()");
		expect(jobs.finalize?.permissions).toMatchObject({ checks: "write" });
		const run = runCommands(stepsOf(evidence, "finalize"));
		expect(run).toContain("check-runs");
		expect(run).toContain("--method PATCH");
		expect(run).toContain('conclusion="success"');
		expect(run).toContain('conclusion="failure"');
		expect(JSON.stringify(jobs.finalize)).toContain("needs.e2e.result");
		expect(run).toContain("::error::");
	});

	it("fork PR 明确说明无写权限并给出处理指针", () => {
		const serialized = JSON.stringify(jobs);
		expect(serialized).toContain("head.repo.full_name");
		expect(serialized).toContain("github.repository");
		expect(evidence.raw).toContain("fork PR");
		expect(evidence.raw).toContain("::error::");
	});
});

describe("e2e.yml 真实栈契约", () => {
	const e2e = loadWorkflow("e2e.yml");
	const jobs = jobsOf(e2e);
	const job = jobs.e2e;

	it("支持 workflow_dispatch 与 workflow_call，sha/segments 必填", () => {
		const on = e2e.workflow.on ?? {};
		expect(Object.keys(on)).toEqual(
			expect.arrayContaining(["workflow_dispatch", "workflow_call"]),
		);
		for (const trigger of ["workflow_dispatch", "workflow_call"] as const) {
			const inputs = inputSchemas(e2e.workflow, trigger);
			expect(inputs.segments?.required, `${trigger} 的 segments 必填`).toBe(
				true,
			);
			// 检出目标由事件上下文决定，不接受 dispatch/调用方传入的 SHA。
			expect(inputs.sha).toBeUndefined();
			expect(inputs.check_run_id).toBeUndefined();
			expect(inputs.pr_number).toBeUndefined();
		}
	});

	it("起 pgvector:pg17 与 redis:7 服务，使用固定占位口令", () => {
		const services = job?.services ?? {};
		const postgres = services.postgres;
		const redis = services.redis;
		expect(postgres, "缺少 postgres service").toBeTruthy();
		expect(postgres?.image).toBe("pgvector/pgvector:pg17");
		expect(postgres?.env?.POSTGRES_DB).toBeTruthy();
		expect(postgres?.env?.POSTGRES_PASSWORD).toBeTruthy();
		expect(postgres?.ports?.join(",") ?? "").toContain("5432");
		expect(redis, "缺少 redis service").toBeTruthy();
		expect(redis?.image).toBe("redis:7-alpine");
		expect(redis?.ports?.join(",") ?? "").toContain("6379");
		expect(JSON.stringify(services)).not.toContain("secrets.");
	});

	it("跑测试的 job 只读，且不缓存不可信代码的构建产物", () => {
		expect(job?.permissions).toMatchObject({ contents: "read" });
		expect(job?.permissions).not.toHaveProperty("checks");
		expect(job?.permissions).not.toHaveProperty("actions");
		const cacheSteps = stepsOf(e2e, "e2e").filter((step) =>
			step.uses?.startsWith("actions/cache"),
		);
		expect(cacheSteps).toEqual([]);
		const checkout = stepsOf(e2e, "e2e").find((step) =>
			step.uses?.startsWith("actions/checkout"),
		);
		expect(checkout?.with?.["persist-credentials"]).toBe(false);
	});

	it("先迁移、再后台启动真实栈、最后运行映射出的段落", () => {
		const commands = runCommands(stepsOf(e2e, "e2e"));
		const migrateIndex = commands.indexOf("bun run db:migrate");
		const devIndex = commands.indexOf("scripts/log-capture.ts");
		const verifyIndex = commands.indexOf("bun run verify:e2e");
		expect(migrateIndex, "缺少 db:migrate").toBeGreaterThanOrEqual(0);
		expect(devIndex, "缺少后台启动 bun run dev").toBeGreaterThanOrEqual(0);
		expect(verifyIndex, "缺少 verify:e2e").toBeGreaterThanOrEqual(0);
		expect(migrateIndex).toBeLessThan(devIndex);
		expect(devIndex).toBeLessThan(verifyIndex);
		expect(commands).toContain("bun install --frozen-lockfile");
		expect(commands).toContain("playwright install");
		// 生产模式启动：先构建，再用 log-capture 分别拉起 server / web / worker。
		expect(commands).toContain("bun run build");
		expect(commands).toContain("scripts/log-capture.ts");
		expect(commands).toContain("apps/server start");
		expect(commands).toContain("apps/web start");
		expect(commands).toContain("start:worker");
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

	it("按事件上下文检出提交，写出占位 .env 并固定 Bun 1.4.5", () => {
		const steps = stepsOf(e2e, "e2e");
		const checkouts = steps.filter((step) =>
			step.uses?.startsWith("actions/checkout"),
		);
		expect(checkouts).toHaveLength(2);
		const prCheckout = checkouts.find((step) =>
			String(step.if ?? "").includes("'pull_request'"),
		);
		const dispatchCheckout = checkouts.find((step) =>
			String(step.if ?? "").includes("!= 'pull_request'"),
		);
		expect(String(prCheckout?.with?.ref ?? "")).toContain("head.sha");
		expect(dispatchCheckout).toBeTruthy();
		expect(dispatchCheckout?.with?.ref).toBeUndefined();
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

	it("工作流只读，不持有任何 check run 写权限（回写由调用方负责）", () => {
		expect(Object.keys(jobs)).toEqual(["e2e"]);
		expect(jobs.e2e?.permissions).toMatchObject({ contents: "read" });
		expect(jobs.e2e?.permissions).not.toHaveProperty("checks");
		expect(allRunCommands(e2e)).not.toContain("check-runs");
	});

	it("不在工作流级授予写权限，且不引用 secrets", () => {
		expect(e2e.workflow.permissions).toBeUndefined();
		for (const [name, value] of Object.entries(jobs)) {
			expect(
				typeof value["timeout-minutes"],
				`${name} 缺少 timeout-minutes`,
			).toBe("number");
		}
		expect(e2e.raw).not.toContain("secrets.");
	});
});

describe("nightly-e2e.yml 夜间全量契约", () => {
	const nightly = loadWorkflow("nightly-e2e.yml");
	const on = nightly.workflow.on ?? {};

	it("UTC 18:00（北京时间 02:00）定时并支持手动触发", () => {
		expect(Object.keys(on)).toEqual(
			expect.arrayContaining(["schedule", "workflow_dispatch"]),
		);
		const schedule = on.schedule as { cron?: string }[] | undefined;
		expect(schedule?.map((entry) => entry.cron)).toContain("0 18 * * *");
	});

	it("复用 e2e.yml 跑全量，并授予 checks 回写与 actions 读取权限", () => {
		const job = jobsOf(nightly).e2e;
		expect(job?.uses).toBe("./.github/workflows/e2e.yml");
		expect(job?.with?.segments).toBe("all");
		expect(job?.with).not.toHaveProperty("sha");
		expect(job?.permissions?.checks).toBeUndefined();
		expect(job?.permissions?.actions).toBe("read");
		expect(job?.permissions?.contents).toBe("read");
	});

	it("工作流级权限覆盖 actions/issues 且不需要 checks 写权限", () => {
		expect(nightly.workflow.permissions).toMatchObject({
			contents: "read",
			actions: "read",
			issues: "write",
		});
		expect(nightly.workflow.permissions).not.toHaveProperty("checks");
		const report = jobsOf(nightly)["report-failure"];
		expect(report?.permissions).toMatchObject({
			contents: "read",
			actions: "read",
			issues: "write",
		});
		// 被复用的 e2e.yml 是只读工作流，没有任何 check run 写权限。
		const called = loadWorkflow("e2e.yml");
		expect(JSON.stringify(jobsOf(called))).not.toContain('"checks":"write"');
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
