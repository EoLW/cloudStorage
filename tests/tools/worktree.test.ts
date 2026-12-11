import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
	cleanEnv,
	createGitRepo,
	runTool,
	runToolJson,
	useTempDir,
} from "./harness";

const SCRIPT = "scripts/worktree.ts";
const BASE_BRANCH = "integration/dev-environment-hardening";

interface BootstrapStep {
	id: string;
	ok: boolean;
	durationMs: number;
	skipped?: boolean;
}

interface BootstrapSuccessJson {
	ok: boolean;
	path: string;
	branch: string;
	base: string;
	commit: string;
	steps: BootstrapStep[];
	durationMs: number;
}

interface BootstrapProblem {
	code: string;
	message: string;
	fix: string;
}

interface BootstrapFailureJson {
	ok: boolean;
	phase: string;
	failedStep?: string;
	problems?: BootstrapProblem[];
	steps?: BootstrapStep[];
}

interface GitResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

function git(cwd: string, args: readonly string[]): GitResult {
	const result = spawnSync("git", [...args], {
		cwd,
		encoding: "utf8",
		shell: false,
		windowsHide: true,
	});
	if (result.error) {
		throw result.error;
	}
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function gitOutput(cwd: string, args: readonly string[]): string {
	const result = git(cwd, args);
	if (result.status !== 0) {
		throw new Error(
			`git ${args.join(" ")} 失败（退出码 ${result.status}）：${result.stderr}`,
		);
	}
	return result.stdout.trim();
}

interface FixtureOptions {
	/** fixture 的 check-types 退出码，默认 0。 */
	checkTypesExitCode?: number;
	/** 是否写入根 .env，默认 true。 */
	withEnv?: boolean;
}

/**
 * 创建只含最小文件的最小 git 仓库 fixture：
 * main 分支上有 .env、package.json（check-types 脚本）与一个集成分支。
 */
function createFixtureRepo(
	tempDir: string,
	options: FixtureOptions = {},
): string {
	const repo = join(tempDir, "repo");
	const checkTypesExitCode = options.checkTypesExitCode ?? 0;
	const files: Record<string, string> = {
		"README.md": "# worktree fixture\n",
		"package.json": `${JSON.stringify(
			{
				name: "worktree-fixture",
				private: true,
				scripts: {
					"check-types": `bun -e "process.exit(${checkTypesExitCode})"`,
				},
			},
			null,
			2,
		)}\n`,
	};
	if (options.withEnv !== false) {
		files[".env"] =
			"DATABASE_URL=postgresql://fixture:fixture@127.0.0.1:1/cloudstorage\n";
	}
	mkdirSync(repo, { recursive: true });
	createGitRepo(repo, files);
	gitOutput(repo, ["branch", BASE_BRANCH]);
	return repo;
}

/** 把 Windows 反斜杠路径归一化为 git 输出的正斜杠形式，便于包含断言。 */
function slash(path: string): string {
	return resolve(path).replace(/\\/g, "/");
}

describe("worktree 引导命令", () => {
	const temp = useTempDir("cloudstorage-worktree-");

	it("--help 列出全部参数并在非 git 目录可用", () => {
		const run = runTool(SCRIPT, ["--help"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(0);
		for (const flag of [
			"--path",
			"--branch",
			"--base",
			"--skip-install",
			"--json",
		]) {
			expect(run.stdout).toContain(flag);
		}
	});

	it("成功创建 worktree、复制 .env，并输出含 path/commit 的单行 JSON", () => {
		const repo = createFixtureRepo(temp.path);
		const target = join(temp.path, "worktrees", "08-demo");
		const { run, json } = runToolJson<BootstrapSuccessJson>(
			SCRIPT,
			[
				"--path",
				target,
				"--branch",
				"ticket/08-demo",
				"--skip-install",
				"--json",
			],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(0);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(true);
		expect(resolve(json.path)).toBe(resolve(target));
		expect(json.branch).toBe("ticket/08-demo");
		// 未传 --base 时使用默认集成分支。
		expect(json.base).toBe(BASE_BRANCH);
		expect(json.commit).toMatch(/^[0-9a-f]{40}$/);
		const stepIds = json.steps.map((step) => step.id);
		expect(stepIds).toContain("check-types");
		expect(json.steps.every((step) => step.ok)).toBe(true);
		// .env 从仓库根复制到工作树。
		expect(readFileSync(join(target, ".env"), "utf8")).toBe(
			readFileSync(join(repo, ".env"), "utf8"),
		);
		// 工作树落在目标路径、分支正确、提交与输出一致。
		expect(slash(gitOutput(target, ["rev-parse", "--show-toplevel"]))).toBe(
			slash(target),
		);
		expect(gitOutput(target, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe(
			"ticket/08-demo",
		);
		expect(gitOutput(target, ["rev-parse", "HEAD"])).toBe(json.commit);
		expect(gitOutput(repo, ["worktree", "list", "--porcelain"])).toContain(
			slash(target),
		);
	});

	it("人类可读输出给出后续可用路径", () => {
		const repo = createFixtureRepo(temp.path);
		const target = join(temp.path, "worktrees", "08-human");
		const run = runTool(
			SCRIPT,
			["--path", target, "--branch", "ticket/08-human", "--skip-install"],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(0);
		expect(run.stdout).toContain(target);
		expect(run.stdout).toContain("cd");
	});

	it("目标路径已存在时报错且不创建分支或工作树", () => {
		const repo = createFixtureRepo(temp.path);
		const target = join(temp.path, "existing-target");
		mkdirSync(target, { recursive: true });
		writeFileSync(join(target, "keep.txt"), "keep", "utf8");
		const { run, json } = runToolJson<BootstrapFailureJson>(
			SCRIPT,
			[
				"--path",
				target,
				"--branch",
				"ticket/08-demo",
				"--skip-install",
				"--json",
			],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(false);
		expect(json.problems?.map((problem) => problem.code)).toContain(
			"path-exists",
		);
		expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep");
		expect(gitOutput(repo, ["branch", "--list", "ticket/08-demo"])).toBe("");
	});

	it("分支已存在时报错且不创建工作树", () => {
		const repo = createFixtureRepo(temp.path);
		gitOutput(repo, ["branch", "ticket/08-demo"]);
		const target = join(temp.path, "worktrees", "08-demo");
		const { run, json } = runToolJson<BootstrapFailureJson>(
			SCRIPT,
			[
				"--path",
				target,
				"--branch",
				"ticket/08-demo",
				"--skip-install",
				"--json",
			],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		expect(json.problems?.map((problem) => problem.code)).toContain(
			"branch-exists",
		);
		expect(existsSync(target)).toBe(false);
	});

	it("根 .env 缺失时给出修复提示且不创建工作树", () => {
		const repo = createFixtureRepo(temp.path, { withEnv: false });
		const target = join(temp.path, "worktrees", "08-demo");
		const { run, json } = runToolJson<BootstrapFailureJson>(
			SCRIPT,
			[
				"--path",
				target,
				"--branch",
				"ticket/08-demo",
				"--skip-install",
				"--json",
			],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		const problem = json.problems?.find((item) => item.code === "env-missing");
		expect(problem?.message).toContain(".env");
		expect(problem?.fix).toContain(".env");
		expect(existsSync(target)).toBe(false);
	});

	it("基准分支不是 integration/* 时报错", () => {
		const repo = createFixtureRepo(temp.path);
		const target = join(temp.path, "worktrees", "08-demo");
		const { run, json } = runToolJson<BootstrapFailureJson>(
			SCRIPT,
			[
				"--path",
				target,
				"--branch",
				"ticket/08-demo",
				"--base",
				"main",
				"--skip-install",
				"--json",
			],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		expect(json.problems?.map((problem) => problem.code)).toContain(
			"base-not-integration",
		);
		expect(existsSync(target)).toBe(false);
	});

	it("基准分支不存在时报错", () => {
		const repo = createFixtureRepo(temp.path);
		const target = join(temp.path, "worktrees", "08-demo");
		const { run, json } = runToolJson<BootstrapFailureJson>(
			SCRIPT,
			[
				"--path",
				target,
				"--branch",
				"ticket/08-demo",
				"--base",
				"integration/does-not-exist",
				"--skip-install",
				"--json",
			],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		expect(json.problems?.map((problem) => problem.code)).toContain(
			"base-missing",
		);
		expect(existsSync(target)).toBe(false);
	});

	it("check-types 退出 1 时命令失败，保留工作树现场", () => {
		const repo = createFixtureRepo(temp.path, { checkTypesExitCode: 1 });
		const target = join(temp.path, "worktrees", "08-demo");
		const { run, json } = runToolJson<BootstrapFailureJson>(
			SCRIPT,
			[
				"--path",
				target,
				"--branch",
				"ticket/08-demo",
				"--skip-install",
				"--json",
			],
			{ cwd: repo, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		expect(json.phase).toBe("steps");
		expect(json.failedStep).toBe("check-types");
		const checkTypesStep = json.steps?.find(
			(step) => step.id === "check-types",
		);
		expect(checkTypesStep?.ok).toBe(false);
		// 失败后不删除工作树，便于排查。
		expect(existsSync(target)).toBe(true);
		expect(existsSync(join(target, ".env"))).toBe(true);
	});

	it("缺少必填参数时以用法错误退出并给出用法提示", () => {
		const run = runTool(SCRIPT, ["--branch", "ticket/08-demo"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(2);
		expect(`${run.stdout}${run.stderr}`).toContain("--path");

		const jsonRun = runToolJson<BootstrapFailureJson>(SCRIPT, ["--json"], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(jsonRun.run.status).toBe(2);
		expect(jsonRun.json.ok).toBe(false);
		expect(jsonRun.json.phase).toBe("usage");
	});
});
