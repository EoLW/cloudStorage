import { appendFileSync } from "node:fs";

import { EXIT_USAGE, parseJsonFlag } from "./lib/cli";
import {
	describeScopeMap,
	E2E_SEGMENTS,
	type E2eScopeDecision,
	scopeForPaths,
} from "./lib/e2e-scope-map";
import { resolveRootDir } from "./lib/env";
import { runCommand } from "./lib/exec";

/**
 * E2E 范围判定：输入变更路径，输出「必须运行哪几段 E2E」或「不需要」。
 *
 * 输入三选一：
 * - `--base <ref>`：与 `<ref>` 的 merge-base 比较（默认 origin/main，不存在时 main）；
 * - `--stdin`：从标准输入逐行读取仓库相对路径；
 * - `--list`：输出映射表 JSON（供完整性测试与人工审阅）。
 *
 * 输出契约：`--json` 时 stdout 只有一行 `{ ok, mode, segments, files, assignments }`；
 * 人工可读模式只输出一行结论。本命令是「报告」而非「门禁」，判定成功即退出码 0。
 */

const USAGE = [
	"用法：bun run e2e:scope [--base <ref>] [--stdin] [--json] [--github-output] [--list]",
	"",
	"  --base <ref>     与基准引用（默认 origin/main，不存在时 main）的 merge-base 比较",
	"  --stdin          从标准输入逐行读取变更路径",
	"  --json           stdout 只输出一行 JSON：{ ok, mode, segments, files, assignments }",
	"  --github-output  把 needs_e2e / mode / segments 写入 $GITHUB_OUTPUT",
	"  --list           输出路径 → 段落映射表 JSON",
	"",
	"示例：",
	"  bun run e2e:scope --base origin/main",
	"  git diff --name-only main..HEAD | bun run e2e:scope --stdin",
].join("\n");

interface ParsedOptions {
	/** 显式基准引用；undefined 表示使用默认（origin/main，失败回退 main）。 */
	base?: string;
	stdin: boolean;
	githubOutput: boolean;
	list: boolean;
	help: boolean;
}

function usageError(json: boolean, message: string): never {
	if (json) {
		process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		process.stderr.write(`${message}\n\n${USAGE}\n`);
	}
	process.exit(EXIT_USAGE);
}

function parseArgs(json: boolean, argv: readonly string[]): ParsedOptions {
	const options: ParsedOptions = {
		stdin: false,
		githubOutput: false,
		list: false,
		help: false,
	};
	for (let index = 0; index < argv.length; index += 1) {
		const argument = argv[index] ?? "";
		if (argument === "--stdin") {
			options.stdin = true;
			continue;
		}
		if (argument === "--github-output") {
			options.githubOutput = true;
			continue;
		}
		if (argument === "--list") {
			options.list = true;
			continue;
		}
		if (argument === "--help" || argument === "-h") {
			options.help = true;
			continue;
		}
		if (argument === "--base") {
			const value = argv[index + 1];
			if (!value || value.startsWith("-")) {
				usageError(json, "--base 需要一个基准引用，例如 --base origin/main");
			}
			options.base = value;
			index += 1;
			continue;
		}
		if (argument.startsWith("--base=")) {
			options.base = argument.slice("--base=".length);
			continue;
		}
		if (argument.startsWith("-")) {
			usageError(json, `未知参数：${argument}`);
		}
		usageError(
			json,
			`不接受位置参数：${argument}；变更路径请通过 --stdin 传入`,
		);
	}
	if (options.stdin && options.list) {
		usageError(json, "--stdin 与 --list 不能同时使用");
	}
	if (options.stdin && options.base !== undefined) {
		usageError(json, "--stdin 与 --base 不能同时使用");
	}
	return options;
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.from(chunk as Buffer));
	}
	return Buffer.concat(chunks).toString("utf8");
}

interface GitResult {
	code: number | null;
	stdout: string;
	stderr: string;
}

async function git(root: string, args: readonly string[]): Promise<GitResult> {
	const result = await runCommand("git", args, { cwd: root, mode: "capture" });
	return {
		code: result.code,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

/** 解析基准引用：显式值必须存在；缺省时先试 origin/main，再试 main。 */
async function resolveBaseRef(
	root: string,
	explicit: string | undefined,
): Promise<string> {
	const candidates = explicit ? [explicit] : ["origin/main", "main"];
	for (const candidate of candidates) {
		const verify = await git(root, [
			"rev-parse",
			"--verify",
			"--quiet",
			`${candidate}^{commit}`,
		]);
		if (verify.code === 0) return candidate;
	}
	if (explicit) {
		throw new Error(
			`找不到基准引用：${explicit}（git rev-parse --verify 失败；请确认已 fetch 该分支）`,
		);
	}
	throw new Error(
		"找不到默认基准引用 origin/main 或 main；请用 --base 指定要比较的分支",
	);
}

async function changedPaths(
	root: string,
	explicitBase: string | undefined,
): Promise<string[]> {
	const base = await resolveBaseRef(root, explicitBase);
	const mergeBase = await git(root, ["merge-base", base, "HEAD"]);
	const mergeBaseSha = mergeBase.code === 0 ? mergeBase.stdout.trim() : "";
	const range = mergeBaseSha ? `${mergeBaseSha}..HEAD` : `${base}..HEAD`;
	const diff = await git(root, [
		"diff",
		"--name-only",
		"--diff-filter=ACMR",
		range,
	]);
	if (diff.code !== 0) {
		throw new Error(
			`git diff 失败（${range}）：${diff.stderr.trim() || `退出码 ${diff.code ?? "未知"}`}`,
		);
	}
	return diff.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

/** 写入 GitHub Actions 的输出（供后续 job 决定是否触发 E2E 工作流）。 */
function writeGithubOutput(decision: E2eScopeDecision): void {
	const target = process.env.GITHUB_OUTPUT?.trim();
	if (!target) {
		throw new Error(
			"--github-output 只能在 GitHub Actions 中使用（未设置 GITHUB_OUTPUT）",
		);
	}
	const lines = [
		`needs_e2e=${decision.mode !== "none"}`,
		`mode=${decision.mode}`,
		`segments=${decision.segments.join(" ")}`,
	];
	appendFileSync(target, `${lines.join("\n")}\n`, "utf8");
}

/** 人工可读模式的一行结论。 */
function describeDecision(decision: E2eScopeDecision): string {
	if (decision.mode === "none") {
		return `E2E 范围：不需要运行 E2E（${decision.files.length} 个变更文件均不影响运行时行为）`;
	}
	if (decision.mode === "all") {
		return `E2E 范围：需要全部 ${E2E_SEGMENTS.length} 个段落（存在未匹配的路径或测试基建改动，安全兜底为全量；共 ${decision.files.length} 个文件）`;
	}
	return `E2E 范围：需要 ${decision.segments.length} 个段落：${decision.segments.join("、")}（共 ${decision.files.length} 个文件）`;
}

async function main(): Promise<void> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	const options = parseArgs(json, args);
	if (options.help) {
		process.stdout.write(`${USAGE}\n`);
		return;
	}
	if (options.list) {
		process.stdout.write(`${JSON.stringify(describeScopeMap())}\n`);
		return;
	}

	const root = resolveRootDir();
	const paths = options.stdin
		? (await readStdin())
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean)
		: await changedPaths(root, options.base);
	const decision = scopeForPaths(paths);
	if (options.githubOutput) writeGithubOutput(decision);
	const human = describeDecision(decision);
	if (json) {
		process.stderr.write(`${human}\n`);
		process.stdout.write(`${JSON.stringify({ ok: true, ...decision })}\n`);
	} else {
		process.stdout.write(`${human}\n`);
	}
}

void main()
	.then(() => {
		process.exit(0);
	})
	.catch((error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		const json = process.argv.includes("--json");
		if (json) {
			process.stdout.write(
				`${JSON.stringify({ ok: false, error: message })}\n`,
			);
		} else {
			process.stderr.write(`${message}\n`);
		}
		process.exit(1);
	});
