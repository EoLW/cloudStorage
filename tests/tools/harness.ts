import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach } from "vitest";

import { resolveTestTempDir } from "../../test-temp";
import { readRootEnv } from "../e2e/root-env";

/**
 * 工具命令测试共用的进程与 fixture 工具。
 *
 * 本文件只提供「启动进程 + 临时 fixture」的通用能力；测试断言退出码、stdout/stderr
 * 文案与 JSON 输出，不导入 scripts/ 下的实现模块。
 */

/** 仓库根目录（由本文件位置推导，与测试进程 cwd 无关）。 */
export const REPO_ROOT = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);

const BUN_EXECUTABLE = /(^|[\\/])bun(\.exe)?$/i.test(process.execPath)
	? process.execPath
	: process.platform === "win32"
		? "bun.exe"
		: "bun";

/** 运行 bun 脚本时使用的可执行文件（Windows 下带 .exe，避免依赖 shell）。 */
export function bunExecutable(): string {
	return BUN_EXECUTABLE;
}

/** 测试临时目录的根：与仓库测试统一使用 test-temp.ts 的解析结果。 */
export function toolTempRoot(): string {
	return resolveTestTempDir() ?? tmpdir();
}

export interface ToolRun {
	status: number | null;
	stdout: string;
	stderr: string;
	durationMs: number;
}

export interface RunToolOptions {
	/** 子进程工作目录；默认仓库根目录。 */
	cwd?: string;
	/** 完整的环境变量；不传则继承当前测试进程。 */
	env?: NodeJS.ProcessEnv;
	/** 超时毫秒数，默认 60 秒。 */
	timeoutMs?: number;
	/** 通过标准输入传给子进程的内容（测试 `--stdin` 类命令）。 */
	input?: string;
}

/**
 * 用 bun 子进程运行仓库内的工具脚本（相对仓库根目录的路径）。
 */
export function runTool(
	script: string,
	args: readonly string[] = [],
	options: RunToolOptions = {},
): ToolRun {
	const startedAt = Date.now();
	const result = spawnSync(
		bunExecutable(),
		[resolve(REPO_ROOT, script), ...args],
		{
			cwd: options.cwd ?? REPO_ROOT,
			env: options.env ?? process.env,
			encoding: "utf8",
			input: options.input,
			shell: false,
			windowsHide: true,
			timeout: options.timeoutMs ?? 60_000,
			maxBuffer: 32 * 1024 * 1024,
		},
	);
	if (result.error) {
		throw result.error;
	}
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
		durationMs: Date.now() - startedAt,
	};
}

/** 取 stdout 中最后一行非空内容并解析为 JSON（工具 JSON 输出必须是单行）。 */
export function parseLastJsonLine<T = Record<string, unknown>>(
	stdout: string,
): T {
	const line = stdout
		.split(/\r?\n/)
		.map((value) => value.trim())
		.filter(Boolean)
		.at(-1);
	if (!line) {
		throw new Error(`stdout 中没有 JSON 输出：${JSON.stringify(stdout)}`);
	}
	try {
		return JSON.parse(line) as T;
	} catch (error) {
		throw new Error(
			`无法解析 JSON 输出（${(error as Error).message}）：${line}`,
		);
	}
}

/** 运行工具命令并解析其单行 JSON 输出。 */
export function runToolJson<T = Record<string, unknown>>(
	script: string,
	args: readonly string[] = [],
	options: RunToolOptions = {},
): { run: ToolRun; json: T } {
	const run = runTool(script, args, options);
	return { run, json: parseLastJsonLine<T>(run.stdout) };
}

export interface TempDirFixture {
	/** 临时目录绝对路径；beforeEach 之后可用。 */
	readonly path: string;
	/** 写入文件（自动创建父目录），返回绝对路径。 */
	file(relativePath: string, content: string): Promise<string>;
	/** 创建目录，返回绝对路径。 */
	mkdirp(relativePath: string): Promise<string>;
}

/**
 * 声明一个测试结束自动清理的临时目录 fixture。
 *
 * 必须在 describe 作用域内调用一次：注册 beforeEach 创建、afterEach 删除。
 */
export function useTempDir(prefix = "cloudstorage-tools-"): TempDirFixture {
	let current = "";
	beforeEach(async () => {
		current = await mkdtemp(join(toolTempRoot(), prefix));
	});
	afterEach(async () => {
		if (current) {
			await rm(current, { recursive: true, force: true });
			current = "";
		}
	});
	return {
		get path() {
			return current;
		},
		async file(relativePath, content) {
			const target = join(current, relativePath);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, content, "utf8");
			return target;
		},
		async mkdirp(relativePath) {
			const target = join(current, relativePath);
			await mkdir(target, { recursive: true });
			return target;
		},
	};
}

const ENV_ALLOWLIST = [
	"PATH",
	"Path",
	"PATHEXT",
	"SystemRoot",
	"SYSTEMROOT",
	"windir",
	"ComSpec",
	"COMSPEC",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"HOME",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"TEMP",
	"TMP",
	"TMPDIR",
	"TZ",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
];

/**
 * 构造最小子进程环境：只保留运行 bun 所需的系统变量，剔除仓库连接配置。
 *
 * 用来在临时 fixture 里验证「缺什么、怎么修」，避免本机环境变量掩盖问题。
 */
export function cleanEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const key of ENV_ALLOWLIST) {
		const value = process.env[key];
		if (value !== undefined) {
			env[key] = value;
		}
	}
	return { ...env, ...overrides };
}

/** 读取仓库根目录 .env 的解析结果（只读，不写入进程环境）。 */
export function readRootEnvValues(): Record<string, string> {
	return readRootEnv(REPO_ROOT);
}

/**
 * 创建最小 git 仓库 fixture：初始化 main 分支、写入初始文件并提交。
 */
export function createGitRepo(
	directory: string,
	files: Record<string, string> = { "README.md": "# fixture\n" },
): void {
	const run = (args: string[]) => {
		const result = spawnSync("git", args, {
			cwd: directory,
			encoding: "utf8",
			shell: false,
			windowsHide: true,
		});
		if (result.error) {
			throw result.error;
		}
		if (result.status !== 0) {
			throw new Error(
				`git ${args.join(" ")} 失败（退出码 ${result.status}）：${result.stderr ?? ""}`,
			);
		}
	};
	run(["init", "-b", "main"]);
	run(["config", "user.email", "tools@example.test"]);
	run(["config", "user.name", "tools fixture"]);
	run(["config", "core.autocrlf", "false"]);
	for (const [relativePath, content] of Object.entries(files)) {
		const target = join(directory, relativePath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content, "utf8");
	}
	run(["add", "-A"]);
	run(["commit", "-m", "fixture: 初始提交"]);
}
