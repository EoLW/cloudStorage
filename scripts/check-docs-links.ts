import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";

import {
	createReporter,
	EXIT_USAGE,
	formatDuration,
	parseJsonFlag,
} from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import { runCommand } from "./lib/exec";
import { writeStderr, writeStdout } from "./lib/stdio";

/**
 * 文档相对链接检查：扫描已跟踪的 README.md、AGENTS.md、TESTING.md 与 docs/**,
 * 解析 Markdown 里的相对链接并确认目标存在。
 *
 * 只检查相对链接；跳过外链（http/https 等协议）、纯锚点（#...）、mailto、
 * 代码块与行内代码。`.scratch/` 与 node_modules 不在扫描范围内（前者不是
 * 面向维护者的文档，后者不会被 git 跟踪）。
 *
 * 退出码：0 全部有效、1 存在失效链接或无法读取仓库、2 参数用法错误。
 */

const USAGE = [
	"用法：bun run docs:links [--json]",
	"",
	"  --json   stdout 只输出一行 JSON：{ ok, files, links, problems }",
	"  --help   显示本帮助",
	"",
	"扫描范围：已跟踪的 README.md、AGENTS.md、TESTING.md、docs/**/*.md。",
	"跳过：http(s)/mailto 等外链、纯锚点、代码块与行内代码、未跟踪文件。",
].join("\n");

/** 扫描范围：根目录三份文档 + docs 下的全部 Markdown。 */
const SCAN_PATTERN = /^(?:README\.md|AGENTS\.md|TESTING\.md|docs\/.+\.md)$/;

interface LinkProblem {
	file: string;
	line: number;
	target: string;
	reason: string;
}

interface ParsedArgs {
	help: boolean;
}

function usageError(json: boolean, message: string): never {
	const text = `${message}\n${USAGE}`;
	if (json) {
		writeStderr(`${text}\n`);
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`${text}\n`);
	}
	process.exit(EXIT_USAGE);
}

function parseArgs(json: boolean, argv: readonly string[]): ParsedArgs {
	let help = false;
	for (const argument of argv) {
		if (argument === "--help" || argument === "-h") {
			help = true;
			continue;
		}
		usageError(
			json,
			argument.startsWith("-")
				? `未知参数：${argument}`
				: `不接受位置参数：${argument}`,
		);
	}
	return { help };
}

/** 读取 git 已跟踪的 Markdown，过滤到扫描范围并按路径排序。 */
async function listTrackedMarkdown(root: string): Promise<string[]> {
	const result = await runCommand("git", ["ls-files", "-z", "--", "*.md"], {
		cwd: root,
		mode: "capture",
	});
	if (result.code !== 0) {
		const detail =
			result.stderr.trim().split(/\r?\n/)[0] ||
			`退出码 ${result.code ?? "未知"}`;
		throw new Error(
			`无法读取已跟踪的 Markdown（${root}）：${detail}；确认当前目录是 git 仓库`,
		);
	}
	return result.stdout
		.split("\0")
		.map((value) => value.trim())
		.filter((value) => value.length > 0)
		.map((value) => value.replace(/\\/g, "/"))
		.filter((value) => SCAN_PATTERN.test(value))
		.sort();
}

/**
 * 去掉围栏代码块与行内代码，同时保持行号不变。
 * 代码块内的链接只是示例，不参与检查。
 */
function stripCode(content: string): string {
	const lines = content.split(/\r?\n/);
	const output: string[] = [];
	let fence: { character: string; length: number } | null = null;
	for (const line of lines) {
		const trimmed = line.trimStart();
		const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
		const fenceCharacter = fenceMatch?.[1]?.[0];
		const fenceLength = fenceMatch?.[1]?.length ?? 0;
		if (fence) {
			if (fenceCharacter === fence.character && fenceLength >= fence.length) {
				fence = null;
			}
			output.push("");
			continue;
		}
		if (fenceCharacter) {
			fence = { character: fenceCharacter, length: fenceLength };
			output.push("");
			continue;
		}
		output.push(line.replace(/`[^`]*`/g, ""));
	}
	return output.join("\n");
}

interface RawLink {
	line: number;
	target: string;
}

/** 逐行提取 Markdown 链接（含图片）目标，保留行号。 */
function extractLinks(content: string): RawLink[] {
	const links: RawLink[] = [];
	const lines = stripCode(content).split("\n");
	const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
	for (const [index, line] of lines.entries()) {
		let match: RegExpExecArray | null = linkPattern.exec(line);
		while (match) {
			const raw = match[1] ?? "";
			links.push({ line: index + 1, target: normalizeTarget(raw) });
			match = linkPattern.exec(line);
		}
	}
	return links.filter((link) => link.target.length > 0);
}

/** 去掉可选的 Markdown 标题（`[x](path "title")`）并处理尖括号形式。 */
function normalizeTarget(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith("<")) {
		const end = trimmed.indexOf(">");
		return end > 0 ? trimmed.slice(1, end).trim() : trimmed;
	}
	return trimmed.split(/\s+/)[0] ?? "";
}

/** 判断是否属于「不检查」的链接：外链、纯锚点、协议链接与协议相对地址。 */
function shouldSkip(target: string): boolean {
	if (!target) return true;
	if (target.startsWith("#")) return true;
	if (target.startsWith("//")) return true;
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return true;
	return false;
}

/** 检查单条相对链接：解析到仓库内路径并确认存在。 */
function checkLink(
	root: string,
	file: string,
	line: number,
	target: string,
): LinkProblem | null {
	const pathPart = (target.split("#")[0] ?? "").split("?")[0] ?? "";
	if (!pathPart) return null;
	let decoded = pathPart;
	try {
		decoded = decodeURIComponent(pathPart);
	} catch {
		// 保留原样，交给存在性检查给出原因
	}
	const baseDirectory = dirname(resolve(root, file));
	const absolute = decoded.startsWith("/")
		? resolve(root, decoded.slice(1))
		: isAbsolute(decoded)
			? resolve(decoded)
			: resolve(baseDirectory, decoded);
	const relativeToRoot = relative(root, absolute);
	const insideRoot =
		relativeToRoot === "" ||
		(!relativeToRoot.startsWith("..") && !isAbsolute(relativeToRoot));
	if (!insideRoot) {
		return {
			file,
			line,
			target,
			reason: "链接指向仓库外（文档只应链接仓库内文件）",
		};
	}
	if (!existsSync(absolute)) {
		return { file, line, target, reason: "目标不存在" };
	}
	return null;
}

async function main(): Promise<void> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	const reporter = createReporter({ json });
	const parsed = parseArgs(json, args);
	if (parsed.help) {
		writeStdout(`${USAGE}\n`);
		return;
	}

	const startedAt = Date.now();
	const root = resolveRootDir();
	let files: string[];
	try {
		files = await listTrackedMarkdown(root);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		reporter.fail(
			"无法读取已跟踪的 Markdown",
			message,
			"在 git 仓库根目录运行：bun run docs:links",
		);
		reporter.finish({
			ok: false,
			phase: "scan",
			problems: [{ file: "", line: 0, target: "", reason: message }],
			durationMs: Date.now() - startedAt,
		});
	}

	const problems: LinkProblem[] = [];
	let links = 0;
	for (const file of files) {
		const content = readFileSync(resolve(root, file), "utf8");
		for (const link of extractLinks(content)) {
			if (shouldSkip(link.target)) continue;
			links += 1;
			const problem = checkLink(root, file, link.line, link.target);
			if (problem) problems.push(problem);
		}
	}

	const durationMs = Date.now() - startedAt;
	if (problems.length === 0) {
		reporter.ok(
			"文档链接检查通过",
			`${files.length} 个文件、${links} 条相对链接（${formatDuration(durationMs)}）`,
		);
	} else {
		for (const problem of problems) {
			reporter.fail(
				`${problem.file}:${problem.line}`,
				`→ ${problem.target}（${problem.reason}）`,
				"把链接改成仓库内存在的相对路径（注意大小写与路径分隔符）",
			);
		}
		reporter.info(
			`共 ${problems.length} 条失效链接（扫描 ${files.length} 个文件、${links} 条相对链接）。`,
		);
	}
	reporter.finish({
		ok: problems.length === 0,
		files: files.length,
		links,
		problems,
		durationMs,
	});
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	const json = process.argv.includes("--json");
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`文档链接检查失败：${message.split(/\r?\n/)[0]}\n`);
	}
	process.exit(1);
});
