import { describe, expect, it } from "vitest";

import {
	cleanEnv,
	parseLastJsonLine,
	REPO_ROOT,
	runTool,
	runToolJson,
	type TempDirFixture,
	useTempDir,
} from "./harness";

/**
 * 工单检查器契约测试。
 *
 * 只通过「启动 bun 子进程 + 临时议题目录 fixture」断言退出码、stdout/stderr 与
 * 单行 JSON 输出；不 import scripts/ 下的实现模块。
 */

const SCRIPT = "scripts/check-issues.ts";

interface Violation {
	file: string;
	line: number;
	code: string;
	message: string;
	fix: string;
}

interface CheckJson {
	ok: boolean;
	violations: Violation[];
}

interface IssueFixture {
	/** Status 行的取值；不传则不写状态行。 */
	status?: string;
	/** 直接给出状态行原文，用于验证加粗等非法写法。 */
	statusLine?: string;
	/** Blocked by 行的取值。 */
	blockedBy?: string;
	/** 是否追加未勾选的验收项。 */
	unchecked?: boolean;
}

/** 生成一份最简议题文件；行号可预测，便于断言 file/line。 */
function issueContent(fixture: IssueFixture): string {
	const lines = ["# fixture 议题", ""];
	if (fixture.statusLine !== undefined) {
		lines.push(fixture.statusLine);
	} else if (fixture.status !== undefined) {
		lines.push(`Status: ${fixture.status}`);
	}
	if (fixture.blockedBy !== undefined) {
		lines.push(`Blocked by: ${fixture.blockedBy}`);
	}
	lines.push("", "- [x] 已完成的验收项");
	if (fixture.unchecked) {
		lines.push("- [ ] 未完成的验收项");
	}
	return `${lines.join("\n")}\n`;
}

/** 求某段文本中以给定前缀开头的第一行的行号（1 起）。 */
function lineOf(content: string, prefix: string): number {
	const index = content
		.split("\n")
		.findIndex((line) => line.startsWith(prefix));
	if (index < 0) {
		throw new Error(`fixture 中找不到以 ${prefix} 开头的行`);
	}
	return index + 1;
}

async function writeIssue(
	temp: TempDirFixture,
	feature: string,
	file: string,
	content: string,
): Promise<void> {
	await temp.file(`.scratch/${feature}/issues/${file}.md`, content);
}

async function writeSpec(
	temp: TempDirFixture,
	feature: string,
	statusLine: string,
): Promise<void> {
	await temp.file(
		`.scratch/${feature}/spec.md`,
		`# fixture 规格\n\n${statusLine}\n`,
	);
}

/** 写入一个通过检查的功能目录：规格进行中，一个已完成议题 + 两个进行中议题。 */
async function writeValidFeature(
	temp: TempDirFixture,
	feature = "demo",
): Promise<void> {
	await writeSpec(temp, feature, "Status: ready-for-agent");
	await writeIssue(
		temp,
		feature,
		"01-first",
		issueContent({ status: "resolved" }),
	);
	await writeIssue(
		temp,
		feature,
		"02-second",
		issueContent({ status: "ready-for-agent", blockedBy: "01" }),
	);
	await writeIssue(
		temp,
		feature,
		"03-third",
		issueContent({ status: "ready-for-agent", blockedBy: "02" }),
	);
}

function runChecker(
	cwd: string,
	args: readonly string[] = [],
): ReturnType<typeof runTool> {
	return runTool(SCRIPT, args, { cwd, env: cleanEnv() });
}

function runCheckerJson(
	cwd: string,
	args: readonly string[] = ["--json"],
): { run: ReturnType<typeof runTool>; json: CheckJson } {
	return runToolJson<CheckJson>(SCRIPT, args, { cwd, env: cleanEnv() });
}

function codes(json: CheckJson): string[] {
	return json.violations.map((violation) => violation.code);
}

function normalize(path: string): string {
	return path.replace(/\\/g, "/");
}

describe("check-issues 工单检查器", () => {
	const temp = useTempDir("cloudstorage-tracker-");

	it("合法议题目录通过并输出单行 JSON", async () => {
		await writeValidFeature(temp);
		// 非 spec.md / issues 的 Markdown 不在扫描范围内。
		await temp.file(
			".scratch/demo/notes.md",
			"# 笔记\n\nStatus: 不是合法状态\n",
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(0);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(true);
		expect(json.violations).toEqual([]);
	});

	it("默认扫描 .scratch 下的全部功能目录", async () => {
		await writeValidFeature(temp, "alpha");
		await writeValidFeature(temp, "beta");

		const run = runChecker(temp.path, ["--json"]);

		expect(run.status).toBe(0);
	});

	it("非法状态值被拒绝，并给出文件、行号与修复提示", async () => {
		await writeValidFeature(temp);
		const content = issueContent({ status: "in-progress" });
		await writeIssue(temp, "demo", "04-bad-status", content);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		const violation = json.violations.find(
			(item) => item.code === "status-invalid",
		);
		expect(violation).toBeDefined();
		expect(normalize(violation?.file ?? "")).toBe(
			".scratch/demo/issues/04-bad-status.md",
		);
		expect(violation?.line).toBe(lineOf(content, "Status:"));
		expect(violation?.message).toContain("in-progress");
		expect(violation?.fix).toBeTruthy();
	});

	it("加粗的状态写法被拒绝", async () => {
		await writeValidFeature(temp);
		const content = issueContent({ statusLine: "**Status:** resolved" });
		await writeIssue(temp, "demo", "04-bold-status", content);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		const violation = json.violations.find(
			(item) => item.code === "status-format",
		);
		expect(violation).toBeDefined();
		expect(violation?.line).toBe(lineOf(content, "**Status:**"));
		expect(violation?.fix).toContain("Status:");
	});

	it("悬空阻塞（引用的议题文件不存在）被拒绝", async () => {
		await writeValidFeature(temp);
		const content = issueContent({
			status: "ready-for-agent",
			blockedBy: "99",
		});
		await writeIssue(temp, "demo", "04-dangling", content);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		const violation = json.violations.find(
			(item) => item.code === "blocked-by-missing",
		);
		expect(violation).toBeDefined();
		expect(violation?.line).toBe(lineOf(content, "Blocked by:"));
		expect(violation?.message).toContain("99");
		expect(violation?.fix).toContain("99");
	});

	it("已 resolved 议题引用未完成的阻塞项被拒绝", async () => {
		await writeValidFeature(temp);
		await writeIssue(
			temp,
			"demo",
			"04-blocked",
			issueContent({ status: "resolved", blockedBy: "05" }),
		);
		const openContent = issueContent({ status: "ready-for-agent" });
		await writeIssue(temp, "demo", "05-open", openContent);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		const violation = json.violations.find(
			(item) => item.code === "blocked-by-unresolved",
		);
		expect(violation).toBeDefined();
		expect(violation?.message).toContain("05-open");
	});

	it("未完成议题引用未完成阻塞项不算违规", async () => {
		await writeValidFeature(temp);
		await writeIssue(
			temp,
			"demo",
			"04-open",
			issueContent({ status: "ready-for-agent", blockedBy: "05" }),
		);
		await writeIssue(
			temp,
			"demo",
			"05-open",
			issueContent({ status: "ready-for-agent" }),
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(0);
		expect(json.violations).toEqual([]);
	});

	it("全部议题进入终态但规格未终态被拒绝", async () => {
		await writeSpec(temp, "demo", "Status: ready-for-agent");
		await writeIssue(
			temp,
			"demo",
			"01-first",
			issueContent({ status: "resolved" }),
		);
		await writeIssue(
			temp,
			"demo",
			"02-second",
			issueContent({ status: "wontfix" }),
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		const violation = json.violations.find(
			(item) => item.code === "spec-not-terminal",
		);
		expect(violation).toBeDefined();
		expect(normalize(violation?.file ?? "")).toBe(".scratch/demo/spec.md");
		expect(violation?.message).toContain("ready-for-agent");
	});

	it("全部议题进入终态但缺少规格文件被拒绝", async () => {
		await writeIssue(
			temp,
			"demo",
			"01-first",
			issueContent({ status: "resolved" }),
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		const violation = json.violations.find(
			(item) => item.code === "spec-missing",
		);
		expect(violation).toBeDefined();
		expect(normalize(violation?.file ?? "")).toBe(".scratch/demo/spec.md");
		expect(violation?.fix).toContain("spec.md");
	});

	it("wontfix 也是终态且不要求勾选验收项", async () => {
		await writeSpec(temp, "demo", "Status: resolved");
		await writeIssue(
			temp,
			"demo",
			"01-first",
			issueContent({ status: "resolved" }),
		);
		await writeIssue(
			temp,
			"demo",
			"02-second",
			issueContent({ status: "wontfix", unchecked: true }),
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(0);
		expect(json.violations).toEqual([]);
	});

	it("resolved 议题存在未勾选验收项被拒绝", async () => {
		await writeSpec(temp, "demo", "Status: ready-for-agent");
		const content = issueContent({ status: "resolved", unchecked: true });
		await writeIssue(temp, "demo", "01-first", content);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		const violation = json.violations.find(
			(item) => item.code === "acceptance-unchecked",
		);
		expect(violation).toBeDefined();
		expect(violation?.line).toBe(lineOf(content, "- [ ]"));
		expect(normalize(violation?.file ?? "")).toBe(
			".scratch/demo/issues/01-first.md",
		);
		expect(violation?.fix).toContain("- [x]");
	});

	it("唯一基线豁免：private-cloud-drive 的未勾验收项放行", async () => {
		await writeSpec(temp, "private-cloud-drive", "Status: resolved");
		await writeIssue(
			temp,
			"private-cloud-drive",
			"01-legacy",
			issueContent({ status: "resolved", unchecked: true }),
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(0);
		expect(json.violations).toEqual([]);
	});

	it("豁免只针对历史目录：其他目录的未勾验收项仍被拒绝", async () => {
		await writeSpec(temp, "demo", "Status: resolved");
		await writeIssue(
			temp,
			"demo",
			"01-first",
			issueContent({ status: "resolved", unchecked: true }),
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		expect(codes(json)).toContain("acceptance-unchecked");
	});

	it("--dir 只检查指定功能目录", async () => {
		await writeValidFeature(temp, "alpha");
		const bad = issueContent({ status: "in-progress" });
		await writeIssue(temp, "alpha", "04-bad", bad);
		await writeValidFeature(temp, "beta");

		const betaRun = runChecker(temp.path, ["--dir", "beta", "--json"]);
		expect(betaRun.status).toBe(0);

		const beta = runCheckerJson(temp.path, ["--dir", "beta", "--json"]);
		expect(beta.json.violations).toEqual([]);

		const alpha = runCheckerJson(temp.path, ["--dir", "alpha", "--json"]);
		expect(alpha.run.status).toBe(1);
		const files = alpha.json.violations.map((item) => normalize(item.file));
		expect(files).toContain(".scratch/alpha/issues/04-bad.md");
		expect(files.every((file) => file.includes("/alpha/"))).toBe(true);
	});

	it("规格缺少状态行被拒绝", async () => {
		await writeSpec(temp, "demo", "# 没有状态");
		await writeIssue(
			temp,
			"demo",
			"01-first",
			issueContent({ status: "resolved" }),
		);

		const { run, json } = runCheckerJson(temp.path);

		expect(run.status).toBe(1);
		const violation = json.violations.find(
			(item) => item.code === "status-missing",
		);
		expect(violation).toBeDefined();
		expect(normalize(violation?.file ?? "")).toBe(".scratch/demo/spec.md");
	});

	it("人类可读输出包含文件路径、行号与修复提示", async () => {
		await writeValidFeature(temp);
		const content = issueContent({ status: "in-progress" });
		await writeIssue(temp, "demo", "04-bad", content);

		const run = runChecker(temp.path);

		expect(run.status).toBe(1);
		expect(run.stdout).toContain(".scratch/demo/issues/04-bad.md");
		expect(run.stdout).toContain("修复：");
		expect(run.stdout).toContain("in-progress");
		expect(run.stdout).not.toMatch(/^\s+at /m);
	});

	it("--dir 指向不存在的功能目录时以用法错误退出", () => {
		const run = runChecker(temp.path, ["--dir", "does-not-exist"]);

		expect(run.status).toBe(2);
		expect(run.stderr).toContain("--dir");
	});

	it("未知参数在 --json 下输出单行 {ok:false,error} 并以 2 退出", () => {
		const run = runChecker(temp.path, ["--bogus", "--json"]);

		expect(run.status).toBe(2);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const json = parseLastJsonLine<{ ok: boolean; error: string }>(run.stdout);
		expect(json.ok).toBe(false);
		expect(json.error).toContain("未知参数");
		expect(json.error).toContain("--bogus");
	});

	it("未知参数在人工模式下写 stderr 并以 2 退出", () => {
		const run = runChecker(temp.path, ["--bogus"]);

		expect(run.status).toBe(2);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("未知参数");
		expect(run.stderr).toContain("用法");
	});

	it("--help --json 输出单行 {ok:true,help} 并以 0 退出", () => {
		const run = runChecker(temp.path, ["--help", "--json"]);

		expect(run.status).toBe(0);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const json = parseLastJsonLine<{ ok: boolean; help: string }>(run.stdout);
		expect(json.ok).toBe(true);
		expect(json.help).toContain("用法");
	});

	it("--help 人工模式输出用法并以 0 退出", () => {
		const run = runChecker(temp.path, ["--help"]);

		expect(run.status).toBe(0);
		expect(run.stdout).toContain("用法");
		expect(run.stdout).toContain("tracker:check");
	});

	it("当前仓库在唯一豁免下全部通过", () => {
		const { run, json } = runToolJson<CheckJson>(SCRIPT, ["--json"], {
			cwd: REPO_ROOT,
			env: cleanEnv(),
			timeoutMs: 60_000,
		});

		expect(run.status).toBe(0);
		expect(json.ok).toBe(true);
		expect(json.violations).toEqual([]);
	});
});
