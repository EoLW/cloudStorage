import { describe, expect, it } from "vitest";

import {
	cleanEnv,
	createGitRepo,
	REPO_ROOT,
	runTool,
	runToolJson,
	useTempDir,
} from "./harness";

/**
 * 文档相对链接检查的进程边界测试：在临时 git fixture 里创建已跟踪的 Markdown，
 * 断言退出码、坏链接的文件 + 行号 + 目标，以及外链/锚点/代码块/未跟踪文件被跳过。
 */

interface DocsLinksJson {
	ok: boolean;
	files: number;
	links: number;
	problems: { file: string; line: number; target: string; reason: string }[];
}

function noProblems(json: DocsLinksJson): void {
	expect(json.problems).toEqual([]);
}

describe("文档相对链接检查", () => {
	const temp = useTempDir("cloudstorage-docs-links-");

	it("通过有效相对链接、锚点、外链与百分号编码，跳过代码块与行内代码", () => {
		createGitRepo(temp.path, {
			"README.md": [
				"# fixture",
				"",
				"[文档](docs/guide.md)",
				"[带锚点](docs/guide.md#section)",
				"[带空格](docs/with%20space.md)",
				"[外链](https://example.com/x)",
				"[锚点](#top)",
				"[邮件](mailto:a@example.com)",
				"",
			].join("\n"),
			"docs/guide.md": [
				"# guide",
				"",
				"[返回](../README.md)",
				"",
				"```md",
				"[代码块里的坏链接](./missing.md)",
				"```",
				"",
				"行内代码 `[也不检查](./missing-too.md)` 不算链接。",
				"",
			].join("\n"),
			"docs/with space.md": "# space\n",
		});
		const { run, json } = runToolJson<DocsLinksJson>(
			"scripts/check-docs-links.ts",
			["--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(0);
		expect(json.ok).toBe(true);
		// README + docs/guide.md + docs/with space.md 都在扫描范围内。
		expect(json.files).toBe(3);
		expect(json.links).toBe(4);
		noProblems(json);
	});

	it("失效链接报告文件、行号与目标，退出码 1，并给出修复提示", () => {
		createGitRepo(temp.path, {
			"README.md": "# fixture\n\n[坏链接](docs/missing.md)\n",
			"docs/guide.md": "# guide\n",
		});
		const { run, json } = runToolJson<DocsLinksJson>(
			"scripts/check-docs-links.ts",
			["--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(1);
		expect(json.ok).toBe(false);
		expect(json.problems).toHaveLength(1);
		expect(json.problems[0]).toMatchObject({
			file: "README.md",
			line: 3,
			target: "docs/missing.md",
		});
		expect(json.problems[0]?.reason.length).toBeGreaterThan(0);

		const human = runTool("scripts/check-docs-links.ts", [], {
			cwd: temp.path,
			env: cleanEnv(),
		});
		expect(human.status).toBe(1);
		expect(human.stdout).toContain("README.md:3");
		expect(human.stdout).toContain("docs/missing.md");
		expect(human.stdout).toContain("修复");
	});

	it("跳过未被 git 跟踪的文件与非扫描范围的 Markdown", async () => {
		createGitRepo(temp.path, {
			"README.md": "[文档](docs/guide.md)\n",
			"docs/guide.md": "# guide\n",
			"notes.md": "[坏链接](missing.md)\n",
		});
		await temp.file("docs/untracked.md", "[坏链接](missing.md)\n");
		const { run, json } = runToolJson<DocsLinksJson>(
			"scripts/check-docs-links.ts",
			["--json"],
			{ cwd: temp.path, env: cleanEnv() },
		);
		expect(run.status).toBe(0);
		expect(json.ok).toBe(true);
		expect(json.files).toBe(2);
		noProblems(json);
	});

	it("CLOUDSTORAGE_ROOT 指向 fixture 时按该仓库根进行检查", () => {
		const files = {
			"README.md": "[文档](docs/guide.md)\n",
			"docs/guide.md": "# guide\n",
		};
		createGitRepo(temp.path, files);
		const { run, json } = runToolJson<DocsLinksJson>(
			"scripts/check-docs-links.ts",
			["--json"],
			{ env: cleanEnv({ CLOUDSTORAGE_ROOT: temp.path }) },
		);
		expect(run.status).toBe(0);
		expect(json.ok).toBe(true);
		expect(json.files).toBe(2);
	});

	it("当前仓库的文档相对链接全部有效", () => {
		const { run, json } = runToolJson<DocsLinksJson>(
			"scripts/check-docs-links.ts",
			["--json"],
			{ cwd: REPO_ROOT, env: cleanEnv(), timeoutMs: 60_000 },
		);
		expect(run.status).toBe(0);
		expect(json.ok).toBe(true);
		noProblems(json);
	});
});
