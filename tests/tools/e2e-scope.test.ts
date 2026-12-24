import { spawn, spawnSync } from "node:child_process";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
	bunExecutable,
	cleanEnv,
	createGitRepo,
	parseLastJsonLine,
	REPO_ROOT,
	runTool,
	useTempDir,
} from "./harness";

/**
 * E2E 范围判定的工具测试。
 *
 * 只通过「启动 bun 子进程 + 临时 fixture」断言退出码、stdout 文案与 JSON 产物，
 * 不 import `scripts/**` 内部函数。完整性检查分成两条：
 * 1. `--list` 暴露的映射表必须覆盖 tests/e2e 下的每个段落；
 * 2. 枚举 apps/**、packages/** 的真实源文件，每个路径要么显式命中规则，要么落进兜底 all。
 */

const SCRIPT = "scripts/e2e-scope.ts";

interface Assignment {
	file: string;
	rule: string | null;
	segments: string[];
}

interface ScopeResult {
	ok: boolean;
	mode: "none" | "subset" | "all";
	segments: string[];
	files: string[];
	assignments?: Assignment[];
}

interface MapRule {
	id: string;
	description: string;
	patterns: string[];
	scope: "all" | "none" | string[];
}

interface ScopeMap {
	ok: boolean;
	segments: string[];
	rules: MapRule[];
	fallback: { pattern: string; scope: "all" | "none" }[];
}

const SEGMENTS = [
	"01-auth",
	"02-files",
	"03-upload",
	"04-share",
	"05-archive",
	"06-webdav",
	"07-admin-storage",
	"08-domain-free-proxy",
	"09-otp-flows",
	"10-upload-recovery",
	"11-ai-rag",
	"12-mcp-server",
];

function actualSpecSegments(): string[] {
	return readdirSync(join(REPO_ROOT, "tests", "e2e"))
		.filter((name) => name.endsWith(".spec.ts"))
		.map((name) => name.slice(0, -".spec.ts".length))
		.sort();
}

function readScopeMap(): ScopeMap {
	const run = runTool(SCRIPT, ["--list"]);
	expect(run.status, run.stderr).toBe(0);
	return parseLastJsonLine<ScopeMap>(run.stdout);
}

/** 用 --stdin 查询一组路径的判定结果（保持 JSON 契约）。 */
function scopeOf(
	paths: readonly string[],
	extraArgs: readonly string[] = [],
): { run: ReturnType<typeof runTool>; json: ScopeResult } {
	const run = runTool(SCRIPT, ["--stdin", "--json", ...extraArgs], {
		input: paths.join("\n"),
	});
	expect(run.status, run.stderr).toBe(0);
	const json = parseLastJsonLine<ScopeResult>(run.stdout);
	expect(json.ok).toBe(true);
	return { run, json };
}

describe("--list 映射表完整性", () => {
	it("段落集合与 tests/e2e/*.spec.ts 完全一致", () => {
		const map = readScopeMap();
		expect(map.ok).toBe(true);
		expect([...map.segments].sort()).toEqual(actualSpecSegments());
		expect([...map.segments].sort()).toEqual([...SEGMENTS].sort());
	});

	it("每个段落至少被一条映射规则的段落集合覆盖", () => {
		const map = readScopeMap();
		const covered = new Set<string>();
		for (const rule of map.rules) {
			if (Array.isArray(rule.scope)) {
				for (const segment of rule.scope) covered.add(segment);
			}
		}
		for (const segment of actualSpecSegments()) {
			expect(covered.has(segment), `没有规则覆盖段落 ${segment}`).toBe(true);
		}
	});

	it("规则 id 唯一、模式非空，且引用的段落都真实存在", () => {
		const map = readScopeMap();
		const ids = map.rules.map((rule) => rule.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const rule of map.rules) {
			expect(
				rule.description.trim().length,
				`${rule.id} 缺少说明`,
			).toBeGreaterThan(0);
			expect(rule.patterns.length, `${rule.id} 缺少模式`).toBeGreaterThan(0);
			if (Array.isArray(rule.scope)) {
				for (const segment of rule.scope) {
					expect(
						map.segments,
						`${rule.id} 引用了未知段落 ${segment}`,
					).toContain(segment);
				}
			} else {
				expect(["all", "none"]).toContain(rule.scope);
			}
		}
	});

	it("兜底为全量：未命中显式规则的路径一律 all", () => {
		const map = readScopeMap();
		const byPattern = new Map(
			map.fallback.map((entry) => [entry.pattern, entry.scope]),
		);
		expect(byPattern.get("**")).toBe("all");
		expect(map.fallback).toHaveLength(1);
	});
});

describe("映射分支", () => {
	const CASES: { name: string; paths: string[]; segments: string[] }[] = [
		{
			name: "上传数据面",
			paths: ["apps/server/src/data-plane.ts"],
			segments: ["03-upload", "08-domain-free-proxy", "10-upload-recovery"],
		},
		{
			name: "同源代理（含 MCP 双入口）",
			paths: [
				"apps/web/src/proxy.ts",
				"apps/web/src/lib/api-proxy.ts",
				"apps/web/src/app/api/[...path]/route.ts",
			],
			segments: [
				"03-upload",
				"08-domain-free-proxy",
				"10-upload-recovery",
				"12-mcp-server",
			],
		},
		{
			name: "上传核心",
			paths: [
				"packages/api/src/uploads/finalize.ts",
				"packages/api/src/uploads.ts",
				"packages/api/src/routers/uploads.ts",
				"apps/web/src/lib/upload-controller.ts",
				"apps/web/src/components/upload/upload-dialog.tsx",
				"packages/api/src/lib/quota.ts",
			],
			segments: ["03-upload", "10-upload-recovery"],
		},
		{
			name: "上传清理后台任务",
			paths: ["packages/api/src/uploads/cleanup.ts"],
			segments: ["03-upload", "05-archive", "10-upload-recovery"],
		},
		{
			name: "认证与一次性验证码",
			paths: [
				"packages/auth/src/index.ts",
				"packages/api/src/routers/auth.ts",
				"packages/api/src/lib/otp.ts",
				"packages/api/src/lib/rate-limit.ts",
				"packages/db/src/schema/auth.ts",
				"apps/web/src/app/(auth)/login/page.tsx",
				"apps/web/src/components/auth/login-form.tsx",
			],
			segments: ["01-auth", "09-otp-flows"],
		},
		{
			name: "分享与公开链接",
			paths: [
				"packages/api/src/routers/shares.ts",
				"packages/api/src/lib/shares.ts",
				"packages/api/src/share-access.ts",
				"apps/web/src/app/s/[token]/page.tsx",
				"apps/web/src/app/(drive)/shares/page.tsx",
				"apps/web/src/components/shares/share-dialog.tsx",
				"apps/web/src/lib/share-url.ts",
			],
			segments: ["04-share"],
		},
		{
			name: "WebDAV",
			paths: [
				"apps/server/src/webdav.ts",
				"packages/api/src/routers/webdav.ts",
				"apps/web/src/app/(drive)/settings/webdav/page.tsx",
				"apps/web/src/components/settings/webdav-view.tsx",
			],
			segments: ["06-webdav"],
		},
		{
			name: "文件、文件夹、回收站、搜索与收藏",
			paths: [
				"packages/api/src/routers/files.ts",
				"packages/api/src/routers/search.ts",
				"packages/api/src/routers/trash.ts",
				"packages/api/src/lib/nodes.ts",
				"apps/web/src/app/(drive)/files/page.tsx",
				"apps/web/src/app/(drive)/trash/page.tsx",
				"apps/web/src/app/(drive)/favorites/page.tsx",
				"apps/web/src/app/(drive)/recent/page.tsx",
				"apps/web/src/app/(drive)/search/page.tsx",
				"apps/web/src/components/drive/file-list.tsx",
				"apps/web/src/components/preview/preview-dialog.tsx",
				"apps/web/src/components/trash/trash-view.tsx",
			],
			segments: ["02-files"],
		},
		{
			name: "后台任务（worker、ZIP、缩略图、同步）",
			paths: [
				"apps/server/src/worker.ts",
				"packages/api/src/archives.ts",
				"packages/api/src/archives/zip.ts",
				"packages/api/src/sync.ts",
				"packages/api/src/sync/execute.ts",
				"packages/api/src/routers/archives.ts",
				"apps/web/src/components/drive/archive-tasks.tsx",
			],
			segments: ["05-archive"],
		},
		{
			name: "存储适配器、连接与管理页",
			paths: [
				"packages/storage/src/s3.ts",
				"packages/storage/src/local.ts",
				"packages/api/src/routers/storage.ts",
				"apps/web/src/app/(drive)/storage/page.tsx",
				"apps/web/src/components/storage/storage-view.tsx",
			],
			segments: ["07-admin-storage"],
		},
		{
			name: "AI 共享后端路径（RAG 与 MCP 语义检索共用）",
			paths: [
				"packages/api/src/ai.ts",
				"packages/api/src/ai/chat.ts",
				"packages/api/src/ai/index.ts",
				"packages/api/src/routers/ai.ts",
				"packages/db/src/schema/ai.ts",
			],
			segments: ["11-ai-rag", "12-mcp-server"],
		},
		{
			name: "AI 私有文档问答前端（RAG）",
			paths: [
				"apps/web/src/components/ai/ai-chat-drawer.tsx",
				"apps/web/src/components/admin/ai-config-view.tsx",
				"apps/web/src/app/(drive)/admin/ai/page.tsx",
				"apps/web/src/components/drive/ai-index-badge.tsx",
				"apps/web/src/lib/ai-chat-sse.ts",
				"apps/web/src/lib/preview-citation.ts",
			],
			segments: ["11-ai-rag"],
		},
		{
			name: "MCP 模块、控制面路由与接入设置页",
			paths: [
				"packages/api/src/mcp.ts",
				"packages/api/src/mcp/handler.ts",
				"packages/api/src/mcp/sandbox.ts",
				"packages/api/src/mcp/search-tools.ts",
				"packages/api/src/mcp/write-tools.ts",
				"packages/api/src/routers/mcp.ts",
				"apps/web/src/app/(drive)/settings/mcp/page.tsx",
				"apps/web/src/components/settings/mcp-view.tsx",
				"apps/web/src/components/settings/mcp-config.tsx",
				"apps/web/src/components/settings/create-mcp-dialog.tsx",
			],
			segments: ["12-mcp-server"],
		},
		{
			name: "设置页共享样式（个人资料、WebDAV 与 MCP 接入共用）",
			paths: ["apps/web/src/components/settings/settings.module.css"],
			segments: ["07-admin-storage", "09-otp-flows", "12-mcp-server"],
		},
		{
			name: "管理页、SMTP、审计与邀请",
			paths: [
				"packages/api/src/routers/admin.ts",
				"packages/api/src/routers/audit.ts",
				"packages/api/src/lib/settings.ts",
				"apps/web/src/app/(drive)/admin/audit/page.tsx",
				"apps/web/src/app/(drive)/admin/smtp/page.tsx",
				"apps/web/src/app/(drive)/settings/profile/page.tsx",
				"apps/web/src/components/admin/audit-view.tsx",
			],
			segments: ["07-admin-storage", "09-otp-flows"],
		},
		{
			name: "测试基建与配置",
			paths: [
				"tests/e2e/helpers.ts",
				"tests/e2e/10-upload-recovery.spec.ts",
				"playwright.config.ts",
				"scripts/run-playwright.ts",
				"tsconfig.json",
				".github/workflows/e2e.yml",
				".github/workflows/e2e-evidence.yml",
				".github/workflows/nightly-e2e.yml",
			],
			segments: SEGMENTS,
		},
		{
			name: "纯文档与议题",
			paths: [
				"README.md",
				"docs/deployment.md",
				".scratch/dev-environment-hardening/issues/05-e2e-scope.md",
			],
			segments: [],
		},
		{
			name: "未匹配的应用/包源路径兜底全量",
			paths: [
				"packages/db/src/schema/drive.ts",
				"packages/api/src/routers/index.ts",
				"packages/api/src/file-space.ts",
				"apps/server/src/app.ts",
				"apps/web/src/lib/href.ts",
			],
			segments: SEGMENTS,
		},
		{
			name: "未匹配的脚本、CI 与根配置兜底全量",
			paths: [
				"scripts/verify.ts",
				"package.json",
				"bun.lock",
				"biome.json",
				"turbo.json",
				"tsconfig.json",
				"vitest.config.ts",
				"test-temp.ts",
				".gitattributes",
				".githooks/pre-commit",
				".github/workflows/verify.yml",
			],
			segments: SEGMENTS,
		},
	];

	for (const testCase of CASES) {
		it(`${testCase.name} → ${testCase.segments.length > 0 ? testCase.segments.join("、") : "不需要"}`, () => {
			const { json } = scopeOf(testCase.paths);
			const expectedMode =
				testCase.segments.length === 0
					? "none"
					: testCase.segments.length === SEGMENTS.length
						? "all"
						: "subset";
			expect(json.mode).toBe(expectedMode);
			expect([...json.segments].sort()).toEqual([...testCase.segments].sort());
		});
	}

	it("多来源路径取并集，文档路径被忽略", () => {
		const { json } = scopeOf([
			"packages/api/src/lib/otp.ts",
			"README.md",
			"packages/api/src/routers/shares.ts",
			"apps/server/src/webdav.ts",
		]);
		expect(json.mode).toBe("subset");
		expect([...json.segments].sort()).toEqual(
			["01-auth", "04-share", "06-webdav", "09-otp-flows"].sort(),
		);
	});

	it("全部段落都被触发时 mode 为 all", () => {
		const { json } = scopeOf([
			"packages/api/src/lib/otp.ts",
			"packages/api/src/routers/shares.ts",
			"apps/server/src/webdav.ts",
			"apps/server/src/worker.ts",
			"packages/storage/src/s3.ts",
			"packages/api/src/routers/files.ts",
			"apps/server/src/data-plane.ts",
			"packages/api/src/routers/ai.ts",
		]);
		expect(json.mode).toBe("all");
		expect(json.segments).toHaveLength(SEGMENTS.length);
	});
});

describe("RAG 评测资产范围", () => {
	it("评测规则排在纯文档之后、通用配置之前", () => {
		const ids = readScopeMap().rules.map((rule) => rule.id);
		expect(ids.indexOf("rag-eval")).toBeGreaterThan(ids.indexOf("docs"));
		expect(ids.indexOf("rag-eval")).toBeLessThan(ids.indexOf("e2e-infra"));
	});
	it.each([
		"scripts/eval-rag.ts",
		"scripts/eval-rag-calibrate.ts",
		"scripts/evals/client.ts",
		"scripts/evals/tsconfig.json",
		"scripts/evals/rag-dataset.json",
		"scripts/evals/corpus-manifest.json",
		"scripts/evals/fixtures/injection-tag-escape.txt",
		"scripts/evals/baselines/.gitkeep",
		"tests/tools/rag-eval.test.ts",
		"apps/server/tests/ai-rag-mechanics.test.ts",
		".env.eval.example",
		".github/workflows/rag-eval.yml",
	])("%s 只触发 11-ai-rag", (file) => {
		const { json } = scopeOf([file]);
		expect(json.mode).toBe("subset");
		expect(json.assignments).toEqual([
			{ file, rule: "rag-eval", segments: ["11-ai-rag"] },
		]);
	});
	it("与文档、共享 AI 模块及未知路径逐步取并集", () => {
		const paths = ["scripts/evals/runner.ts", "docs/ai-rag.md"];
		expect(scopeOf(paths).json.segments).toEqual(["11-ai-rag"]);
		paths.push("packages/api/src/ai/retriever.ts");
		expect(scopeOf(paths).json.segments).toEqual([
			"11-ai-rag",
			"12-mcp-server",
		]);
		paths.push("scripts/evals-other/unknown.ts");
		expect(scopeOf(paths).json.segments).toEqual(SEGMENTS);
	});
});

describe("--stdin 输出契约", () => {
	it("stdout 只有一行 JSON，files 为规范化后的输入路径", () => {
		const run = runTool(SCRIPT, ["--stdin", "--json"], {
			input: "packages\\api\\src\\routers\\shares.ts\n./README.md\n",
		});
		expect(run.status, run.stderr).toBe(0);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const json = parseLastJsonLine<ScopeResult>(run.stdout);
		expect(json.files).toEqual([
			"packages/api/src/routers/shares.ts",
			"README.md",
		]);
		expect(json.assignments).toHaveLength(2);
	});

	it("空输入 → mode none、segments 为空", () => {
		const { json } = scopeOf([]);
		expect(json.mode).toBe("none");
		expect(json.segments).toEqual([]);
		expect(json.files).toEqual([]);
	});

	it("人工可读模式只输出一行结论", () => {
		const run = runTool(SCRIPT, ["--stdin"], {
			input: "packages/api/src/routers/shares.ts\n",
		});
		expect(run.status, run.stderr).toBe(0);
		const lines = run.stdout
			.split(/\r?\n/)
			.map((line) => line.trim())
			.filter(Boolean);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("E2E 范围");
		expect(lines[0]).toContain("04-share");
	});
});

describe("--base 与 git 集成", () => {
	const fixture = useTempDir("cloudstorage-e2e-scope-");

	function git(cwd: string, args: string[]): void {
		const result = spawnSync("git", args, {
			cwd,
			encoding: "utf8",
			shell: false,
			windowsHide: true,
		});
		if (result.error) throw result.error;
		if (result.status !== 0) {
			throw new Error(`git ${args.join(" ")} 失败：${result.stderr ?? ""}`);
		}
	}

	function prepareFeatureRepo(): string {
		const directory = fixture.path;
		createGitRepo(directory, {
			"README.md": "# fixture\n",
			"packages/api/src/routers/shares.ts": "export const shares = 1;\n",
		});
		git(directory, ["checkout", "-b", "feature"]);
		mkdirSync(join(directory, "apps/server/src"), { recursive: true });
		writeFileSync(
			join(directory, "apps/server/src/webdav.ts"),
			"export const webdav = 1;\n",
			"utf8",
		);
		writeFileSync(
			join(directory, "packages/api/src/routers/shares.ts"),
			"export const shares = 2;\n",
			"utf8",
		);
		rmSync(join(directory, "README.md"));
		git(directory, ["add", "-A"]);
		git(directory, ["commit", "-m", "feature: 增量改动"]);
		return directory;
	}

	// Windows 上首次 git 子进程可能被 Defender 扫描拖慢，单独放宽文件级超时。
	it("--base 取 merge-base 的 ACMR 改动（删除不计入）", {
		timeout: 120_000,
	}, () => {
		const directory = prepareFeatureRepo();
		const run = runTool(SCRIPT, ["--base", "main", "--json"], {
			cwd: directory,
		});
		expect(run.status, run.stderr).toBe(0);
		const json = parseLastJsonLine<ScopeResult>(run.stdout);
		expect(json.files).toEqual([
			"apps/server/src/webdav.ts",
			"packages/api/src/routers/shares.ts",
		]);
		expect(json.mode).toBe("subset");
		expect([...json.segments].sort()).toEqual(["04-share", "06-webdav"]);
	});

	it("缺省 --base 时回退到 main（origin/main 不存在）", {
		timeout: 120_000,
	}, () => {
		const directory = prepareFeatureRepo();
		const run = runTool(SCRIPT, ["--json"], { cwd: directory });
		expect(run.status, run.stderr).toBe(0);
		const json = parseLastJsonLine<ScopeResult>(run.stdout);
		expect(json.mode).toBe("subset");
		expect([...json.segments].sort()).toEqual(["04-share", "06-webdav"]);
	});

	it("base 引用不存在时失败并给出可读原因", { timeout: 120_000 }, () => {
		const directory = prepareFeatureRepo();
		const run = runTool(SCRIPT, ["--base", "does-not-exist", "--json"], {
			cwd: directory,
		});
		expect(run.status).toBe(1);
		const json = parseLastJsonLine<Record<string, unknown>>(run.stdout);
		expect(json.ok).toBe(false);
		expect(String(json.error)).toContain("does-not-exist");
	});
});

describe("--github-output", () => {
	const fixture = useTempDir("cloudstorage-e2e-scope-github-");

	function runWithGithubOutput(
		outputPath: string,
		paths: readonly string[],
	): ReturnType<typeof runTool> {
		return runTool(SCRIPT, ["--stdin", "--github-output"], {
			input: paths.join("\n"),
			env: { ...cleanEnv(), GITHUB_OUTPUT: outputPath },
		});
	}

	it("不需要 E2E 时写 needs_e2e=false", async () => {
		const outputPath = await fixture.file("github-output-none.txt", "");
		const run = runWithGithubOutput(outputPath, ["README.md"]);
		expect(run.status, run.stderr).toBe(0);
		const content = readFileSync(outputPath, "utf8");
		expect(content).toContain("needs_e2e=false");
		expect(content).toContain("mode=none");
		expect(content).toContain("segments=\n");
	});

	it("需要子集时写 needs_e2e=true、mode 与段落清单", async () => {
		const outputPath = await fixture.file("github-output-subset.txt", "");
		const run = runWithGithubOutput(outputPath, [
			"packages/api/src/lib/otp.ts",
			"README.md",
		]);
		expect(run.status, run.stderr).toBe(0);
		const content = readFileSync(outputPath, "utf8");
		expect(content).toContain("needs_e2e=true");
		expect(content).toContain("mode=subset");
		expect(content).toContain("segments=01-auth 09-otp-flows");
	});

	it("全部段落时写 mode=all 与全部段落", async () => {
		const outputPath = await fixture.file("github-output-all.txt", "");
		const run = runWithGithubOutput(outputPath, [
			"packages/db/src/schema/drive.ts",
		]);
		expect(run.status, run.stderr).toBe(0);
		const content = readFileSync(outputPath, "utf8");
		expect(content).toContain("needs_e2e=true");
		expect(content).toContain("mode=all");
		expect(content).toContain(`segments=${SEGMENTS.join(" ")}`);
	});
});

describe("仓库树完整性", () => {
	/** 只有明确的文档/议题目录不要求 E2E。 */
	function isDocOnly(file: string): boolean {
		return (
			file.endsWith(".md") ||
			file.startsWith("docs/") ||
			file.startsWith(".scratch/") ||
			/^LICENSE/i.test(file.split("/").at(-1) ?? "")
		);
	}

	/** 用 git 枚举全部跟踪文件（含根配置、脚本、CI 与无扩展名文件）。 */
	function trackedFiles(): string[] {
		const result = spawnSync("git", ["ls-files", "-z"], {
			cwd: REPO_ROOT,
			encoding: "utf8",
			shell: false,
			windowsHide: true,
		});
		if (result.error) throw result.error;
		if (result.status !== 0) {
			throw new Error(`git ls-files 失败：${result.stderr ?? ""}`);
		}
		return result.stdout.split("\0").filter(Boolean).sort();
	}

	it("每个跟踪的非文档文件要么命中显式规则，要么落进全量兜底，绝不 none", () => {
		const files = trackedFiles();
		expect(files.length).toBeGreaterThan(100);
		const run = runTool(SCRIPT, ["--stdin", "--json"], {
			input: files.join("\n"),
		});
		expect(run.status, run.stderr).toBe(0);
		const json = parseLastJsonLine<ScopeResult>(run.stdout);
		expect(json.ok).toBe(true);
		expect(json.assignments).toHaveLength(files.length);
		let explicit = 0;
		for (const assignment of json.assignments ?? []) {
			if (isDocOnly(assignment.file)) {
				expect(
					assignment.segments,
					`${assignment.file} 是文档/议题却被要求 E2E`,
				).toEqual([]);
				continue;
			}
			if (assignment.rule !== null) {
				explicit += 1;
				expect(assignment.segments.length, assignment.file).toBeGreaterThan(0);
				continue;
			}
			expect(
				assignment.segments.length,
				`${assignment.file} 未命中显式规则，也没有落进全量兜底`,
			).toBe(SEGMENTS.length);
		}
		expect(explicit, "映射表没有命中任何真实文件").toBeGreaterThan(0);
	});

	it("跟踪文件清单在慢速管道下仍输出完整单行 JSON（不因退出丢弃缓冲）", async () => {
		const files = trackedFiles();
		const child = spawn(bunExecutable(), [SCRIPT, "--stdin", "--json"], {
			cwd: REPO_ROOT,
			stdio: ["pipe", "pipe", "pipe"],
			shell: false,
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		const closed = new Promise<number | null>((resolvePromise, reject) => {
			child.once("error", reject);
			child.once("close", (code) => resolvePromise(code));
		});
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		// 先暂停读取 stdout，模拟父进程繁忙导致管道背压；旧实现会在此丢弃未刷新缓冲。
		child.stdout?.pause();
		await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stdout?.resume();
		child.stdin?.end(files.join("\n"));
		const code = await closed;
		expect(code, stderr).toBe(0);
		const json = parseLastJsonLine<ScopeResult>(stdout);
		expect(json.ok).toBe(true);
		expect(json.assignments).toHaveLength(files.length);
	});

	it("没有被跟踪的代码/配置/脚本文件被判为不需要 E2E", () => {
		const files = trackedFiles().filter((file) => !isDocOnly(file));
		expect(files.length).toBeGreaterThan(100);
		const run = runTool(SCRIPT, ["--stdin", "--json"], {
			input: files.join("\n"),
		});
		expect(run.status, run.stderr).toBe(0);
		const json = parseLastJsonLine<ScopeResult>(run.stdout);
		for (const assignment of json.assignments ?? []) {
			expect(
				assignment.segments.length,
				`${assignment.file} 被判为不需要 E2E`,
			).toBeGreaterThan(0);
		}
	});
});
