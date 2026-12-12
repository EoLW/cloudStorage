import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
	cleanEnv,
	createGitRepo,
	REPO_ROOT,
	runTool,
	useTempDir,
} from "./harness";

/**
 * 本地提交钩子契约测试。
 *
 * 钩子安装发生在 bun install 的 prepare 阶段，必须只在 git 仓库、非 CI 时
 * 修改 core.hooksPath，且任何失败都不能让安装依赖失败；钩子本身用 POSIX sh
 * 编写，对暂存文件运行 Biome 并把修复结果重新加入暂存区。
 */

// 本机 Windows 上首次启动 bun 子进程可能被 Defender 扫描拖慢，放宽文件级超时。
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** 只保留 bun 所在目录的 PATH，用来模拟「git 完全不可用」的环境。 */
function bunOnlyPath(): string {
	const names = process.platform === "win32" ? ["bun.exe", "bun"] : ["bun"];
	const directories = (process.env.PATH ?? "").split(delimiter);
	for (const directory of directories) {
		if (!directory) continue;
		for (const name of names) {
			if (existsSync(join(directory, name))) return directory;
		}
	}
	throw new Error("测试环境未找到 bun 可执行文件");
}

function hooksPath(directory: string): string {
	const result = spawnSync("git", ["config", "--get", "core.hooksPath"], {
		cwd: directory,
		encoding: "utf8",
		shell: false,
		windowsHide: true,
	});
	// 未配置时 git config --get 返回退出码 1，这里视为空字符串。
	if (result.status !== 0) return "";
	return (result.stdout ?? "").trim();
}

describe("install-hooks 提交钩子安装", () => {
	const temp = useTempDir("cloudstorage-hooks-");

	it("在 git 仓库中把 core.hooksPath 设置为 .githooks", () => {
		createGitRepo(temp.path);
		const run = runTool("scripts/install-hooks.ts", [], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(0);
		expect(hooksPath(temp.path)).toBe(".githooks");
		expect(run.stdout).toContain(".githooks");
	});

	it("重复运行不报错", () => {
		createGitRepo(temp.path);
		for (let index = 0; index < 2; index += 1) {
			const run = runTool("scripts/install-hooks.ts", [], {
				cwd: temp.path,
				env: cleanEnv(),
			});
			expect(run.status).toBe(0);
		}
		expect(hooksPath(temp.path)).toBe(".githooks");
	});

	it("CI 环境静默跳过且不改动仓库配置", () => {
		createGitRepo(temp.path);
		const run = runTool("scripts/install-hooks.ts", [], {
			cwd: temp.path,
			env: cleanEnv({ CI: "true", GITHUB_ACTIONS: "true" }),
		});
		expect(run.status).toBe(0);
		expect(hooksPath(temp.path)).toBe("");
		expect(run.stdout.trim()).toBe("");
	});

	it("非 git 目录静默跳过", () => {
		const run = runTool("scripts/install-hooks.ts", [], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(run.status).toBe(0);
		expect(run.stdout.trim()).toBe("");
	});

	it("git 不可用时不让安装依赖失败", () => {
		createGitRepo(temp.path);
		// PATH 只保留 bun：钩子安装里的 git 调用会失败，但脚本必须吞掉错误。
		const run = runTool("scripts/install-hooks.ts", [], {
			cwd: temp.path,
			env: cleanEnv({ PATH: bunOnlyPath() }),
		});
		expect(run.status).toBe(0);
		expect(hooksPath(temp.path)).toBe("");
	});

	it("bun install 通过 prepare 自动安装钩子", () => {
		const packageJson = JSON.parse(
			readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
		) as { scripts?: Record<string, string> };
		expect(packageJson.scripts?.prepare).toContain("install-hooks");
	});

	it("pre-commit 钩子用 POSIX sh 对暂存文件运行 Biome 并重新加入暂存", () => {
		const hook = readFileSync(
			join(REPO_ROOT, ".githooks", "pre-commit"),
			"utf8",
		);
		expect(hook.startsWith("#!/bin/sh")).toBe(true);
		expect(hook).toContain(
			"biome check --write --staged --no-errors-on-unmatched",
		);
		expect(hook).toContain("git diff --cached");
		expect(hook).toMatch(/git add -- /);
		// 工单 04 会在这里插入工单检查器；预留注释必须存在，避免被无声删掉。
		expect(hook).toContain("tracker:check");
		// 钩子可绕过，CI 是最终守卫：提示里必须写明。
		expect(hook).toContain("--no-verify");
	});
});
