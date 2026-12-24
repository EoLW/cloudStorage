import { existsSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { createReporter, parseJsonFlag, usageError } from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import { writeStderr, writeStdout } from "./lib/stdio";

/**
 * 议题跟踪器检查器。
 *
 * 扫描 .scratch/<feature>/spec.md 与 .scratch/<feature>/issues/ 下的 Markdown 文件，
 * 检查状态词表、阻塞引用、
 * 规格终态与验收勾选。退出码：0 通过、1 存在违规、2 参数用法错误；--json 时
 * stdout 只输出一行 { ok, violations }。
 *
 * 阻塞语义：Blocked by 引用的议题文件必须存在（悬空阻塞一律报错）；此外，已
 * resolved 的议题不得留下未 resolved 的阻塞项。未完成议题允许带着未完成的阻塞
 * 项存在——阻塞中的议题本来就在等待前置工作，只有「关闭时仍被阻塞」才是违规。
 * 当前仓库的 pm2 功能仍在进行中，正是依赖后一条语义保持全绿。
 */

const STATUS_VALUES = [
	"needs-triage",
	"needs-info",
	"ready-for-agent",
	"ready-for-human",
	"wontfix",
	"resolved",
] as const;

type IssueStatus = (typeof STATUS_VALUES)[number];

const STATUS_VALUE_SET: ReadonlySet<string> = new Set(STATUS_VALUES);

/** 终态：resolved 是「完成」，wontfix 是「不处理」；两者都结束议题。 */
const TERMINAL_STATUSES: ReadonlySet<IssueStatus> = new Set([
	"resolved",
	"wontfix",
]);

/**
 * 唯一基线豁免：.scratch/private-cloud-drive/ 是已交付的历史功能，其议题全部
 * resolved 但保留了 110 条未回勾的验收项。工单 04 只豁免这一条「resolved 议题的
 * 未勾验收项」规则，且只针对这个目录；其他目录、其他规则一律不豁免。新功能不得
 * 据此放宽检查，历史债应显式记录而不是静默忽略。
 */
const LEGACY_UNCHECKED_EXEMPT_FEATURES: ReadonlySet<string> = new Set([
	"private-cloud-drive",
]);

const USAGE = "用法：bun run tracker:check [--dir <feature>] [--json]";

interface Violation {
	/** 相对仓库根的路径（统一使用正斜杠）；仓库外路径保持绝对路径。 */
	file: string;
	line: number;
	code: string;
	message: string;
	fix: string;
}

type ViolationDraft = Omit<Violation, "file">;

interface StatusAnalysis {
	status?: IssueStatus;
	statusLine?: number;
	violations: ViolationDraft[];
}

interface ScannedDoc {
	absolutePath: string;
	displayPath: string;
	kind: "spec" | "issue";
	lines: string[];
	status?: IssueStatus;
	statusLine?: number;
}

interface ScannedIssue extends ScannedDoc {
	kind: "issue";
	/** 议题编号（两位数字，取自文件名前缀）。 */
	number?: string;
}

interface ScannedFeature {
	name: string;
	directory: string;
	spec?: ScannedDoc;
	issues: ScannedIssue[];
	/** 议题编号 → 议题文档，用于解析 Blocked by。 */
	issueByNumber: Map<string, ScannedIssue>;
}

/** 参数用法错误：以退出码 2 结束，而不是当作检查失败。 */
class UsageError extends Error {}

function isIssueStatus(value: string): value is IssueStatus {
	return STATUS_VALUE_SET.has(value);
}

function isTerminal(status: IssueStatus | undefined): boolean {
	return status !== undefined && TERMINAL_STATUSES.has(status);
}

/** 统一正斜杠，保证 Windows 与 POSIX 输出一致。 */
function toDisplayPath(root: string, absolutePath: string): string {
	const relation = relative(root, absolutePath);
	const target =
		relation && !relation.startsWith("..") && !isAbsolute(relation)
			? relation
			: absolutePath;
	return target.split(sep).join("/");
}

/** 议题编号统一为两位数字（1 与 01 视为同一编号）。 */
function normalizeNumber(value: string): string {
	return value.padStart(2, "0");
}

/** 文件头（## Comments 之前）的行数；状态与阻塞行只应出现在这里。 */
function headerEnd(lines: readonly string[]): number {
	const index = lines.findIndex((line) => /^##\s+Comments\b/.test(line));
	return index < 0 ? lines.length : index;
}

/** 校验状态行：必须顶格、取值合法；加粗或缩进视为写法违规。 */
function analyzeStatus(lines: readonly string[]): StatusAnalysis {
	const end = headerEnd(lines);
	let status: IssueStatus | undefined;
	let statusLine: number | undefined;
	let formatViolation: ViolationDraft | undefined;
	let invalidViolation: ViolationDraft | undefined;

	for (let index = 0; index < end; index += 1) {
		const line = lines[index] ?? "";
		const bold = /^\s*\*\*Status:\*\*/.test(line);
		const indented = !bold && /^\s+Status:/.test(line);
		if (bold || indented) {
			formatViolation ??= {
				line: index + 1,
				code: "status-format",
				message:
					"Status 行必须顶格书写为 “Status: <值>”，不能加粗或缩进（当前写法：" +
					line.trim() +
					"）",
				fix: "改为顶格的一行 Status: <值>（去掉 ** 与缩进）。",
			};
			continue;
		}
		const plain = /^Status:\s*(.*)$/.exec(line);
		if (!plain) continue;
		const value = (plain[1] ?? "").trim();
		if (isIssueStatus(value)) {
			status ??= value;
			statusLine ??= index + 1;
			continue;
		}
		invalidViolation ??= {
			line: index + 1,
			code: "status-invalid",
			message:
				"状态值 “" +
				value +
				"” 不在允许的词表中（" +
				STATUS_VALUES.join(" / ") +
				"）",
			fix: "把 Status 行改为词表中的取值；完成工单用 resolved，不处理用 wontfix。",
		};
	}

	const violations: ViolationDraft[] = [];
	if (formatViolation) violations.push(formatViolation);
	if (invalidViolation) violations.push(invalidViolation);
	if (!status && violations.length === 0) {
		violations.push({
			line: 1,
			code: "status-missing",
			message: "缺少 Status 行",
			fix: "在文件靠上位置增加一行顶格 Status: <值>（取值见 docs/agents/triage-labels.md）。",
		});
	}
	return { status, statusLine, violations };
}

interface ParsedReferences {
	refs: string[];
	/** 无法解析的引用片段；存在时不能当作合法阻塞列表。 */
	invalidToken?: string;
}

/** 解析 Blocked by 后面的引用列表；支持 01, 02、03–17 与末尾注解。 */
function parseBlockedByReferences(raw: string): ParsedReferences {
	const text = raw.trim();
	if (!text || /^(?:none|无|n\/a)\b/i.test(text)) {
		return { refs: [] };
	}
	// 注解紧跟引用列表，用冒号或括号分隔，例如 01（说明）、01: 说明。
	const listPart = text.split(/[：:（(]/)[0]?.trim() ?? "";
	if (!listPart) return { refs: [] };
	const refs: string[] = [];
	for (const token of listPart.split(/[,\s、，]+/).filter(Boolean)) {
		const match = /^(\d{1,2})(?:\s*[–—-]\s*(\d{1,2}))?$/.exec(token);
		if (!match) return { refs: [], invalidToken: token };
		const start = Number(match[1]);
		const end = match[2] ? Number(match[2]) : start;
		if (end < start || end - start > 100) {
			return { refs: [], invalidToken: token };
		}
		for (let number = start; number <= end; number += 1) {
			refs.push(normalizeNumber(String(number)));
		}
	}
	return { refs: [...new Set(refs)] };
}

/** 解析并记录文档状态，返回状态相关违规。 */
function applyStatus(doc: ScannedDoc): Violation[] {
	const analysis = analyzeStatus(doc.lines);
	doc.status = analysis.status;
	doc.statusLine = analysis.statusLine;
	return analysis.violations.map((draft) => ({
		file: doc.displayPath,
		...draft,
	}));
}

/** 校验议题的阻塞引用与（resolved 议题的）验收勾选。 */
function validateIssueRules(
	issue: ScannedIssue,
	feature: ScannedFeature,
): Violation[] {
	const violations: Violation[] = [];
	const push = (draft: ViolationDraft) => {
		violations.push({ file: issue.displayPath, ...draft });
	};

	const end = headerEnd(issue.lines);
	for (let index = 0; index < end; index += 1) {
		const line = issue.lines[index] ?? "";
		const marker = /^(?:\*\*Blocked by:\*\*|Blocked by:)\s*(.*)$/i.exec(line);
		if (!marker) continue;
		const parsed = parseBlockedByReferences(marker[1] ?? "");
		if (parsed.invalidToken !== undefined) {
			push({
				line: index + 1,
				code: "blocked-by-format",
				message: `Blocked by 行无法解析引用 “${parsed.invalidToken}”`,
				fix: "按 Blocked by: 01, 02 的格式写议题编号，多个用逗号分隔。",
			});
			continue;
		}
		for (const number of parsed.refs) {
			const blocker = feature.issueByNumber.get(number);
			if (!blocker) {
				push({
					line: index + 1,
					code: "blocked-by-missing",
					message: `Blocked by 引用的议题 ${number} 不存在`,
					fix:
						"创建 .scratch/" +
						feature.name +
						"/issues/" +
						number +
						"-<slug>.md，或修正 Blocked by 中的编号。",
				});
				continue;
			}
			if (issue.status === "resolved" && blocker.status !== "resolved") {
				push({
					line: index + 1,
					code: "blocked-by-unresolved",
					message:
						"已 resolved 的议题仍引用未完成的阻塞项 " +
						number +
						"（" +
						blocker.displayPath +
						"）",
					fix:
						"先完成 " +
						blocker.displayPath +
						" 并把它的 Status 设为 resolved，或修正 Blocked by 行。",
				});
			}
		}
	}

	if (
		issue.status === "resolved" &&
		!LEGACY_UNCHECKED_EXEMPT_FEATURES.has(feature.name)
	) {
		for (let index = 0; index < issue.lines.length; index += 1) {
			const line = issue.lines[index] ?? "";
			if (!/^\s*- \[ \]/.test(line)) continue;
			push({
				line: index + 1,
				code: "acceptance-unchecked",
				message: "已 resolved 的议题仍存在未勾选的验收项",
				fix: "把该行改为 - [x]；若验收尚未完成，先把 Status 改回进行中。",
			});
		}
	}
	return violations;
}

/** 全部议题进入终态时，规格必须存在且同为终态。 */
function validateSpecTerminal(feature: ScannedFeature): Violation[] {
	const hasIssues = feature.issues.length > 0;
	const allTerminal = feature.issues.every((issue) => isTerminal(issue.status));
	if (!hasIssues || !allTerminal) return [];
	if (!feature.spec) {
		return [
			{
				file: toDisplayPath(
					resolve(feature.directory, "..", ".."),
					join(feature.directory, "spec.md"),
				),
				line: 1,
				code: "spec-missing",
				message: "功能内所有议题已进入终态，但缺少 spec.md",
				fix:
					"创建 .scratch/" +
					feature.name +
					"/spec.md，并把 Status 设为 resolved（或 wontfix）。",
			},
		];
	}
	if (!isTerminal(feature.spec.status)) {
		const status =
			feature.spec.status === undefined ? "（无法识别）" : feature.spec.status;
		return [
			{
				file: feature.spec.displayPath,
				line: feature.spec.statusLine ?? 1,
				code: "spec-not-terminal",
				message: `功能内所有议题已进入终态，但规格状态 “${status}” 不是终态`,
				fix: "把 spec.md 的 Status 改为 resolved（或 wontfix），并补一句终态说明。",
			},
		];
	}
	return [];
}

async function listMarkdownFiles(directory: string): Promise<string[]> {
	if (!existsSync(directory)) return [];
	const entries = await readdir(directory, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => join(directory, entry.name))
		.sort((left, right) => left.localeCompare(right));
}

async function readDoc(
	root: string,
	absolutePath: string,
	kind: ScannedDoc["kind"],
): Promise<ScannedDoc> {
	const content = await readFile(absolutePath, "utf8");
	return {
		absolutePath,
		displayPath: toDisplayPath(root, absolutePath),
		kind,
		lines: content.split(/\r?\n/),
	};
}

async function scanFeature(
	root: string,
	directory: string,
): Promise<ScannedFeature> {
	const name = directory.split(/[\\/]/).filter(Boolean).at(-1) ?? directory;
	const feature: ScannedFeature = {
		name,
		directory,
		issues: [],
		issueByNumber: new Map(),
	};
	const specPath = join(directory, "spec.md");
	if (existsSync(specPath)) {
		feature.spec = await readDoc(root, specPath, "spec");
	}
	for (const issuePath of await listMarkdownFiles(join(directory, "issues"))) {
		const doc = (await readDoc(root, issuePath, "issue")) as ScannedIssue;
		const fileName = issuePath.split(/[\\/]/).at(-1) ?? "";
		const match = /^(\d{1,2})-/.exec(fileName);
		if (match?.[1]) {
			doc.number = normalizeNumber(match[1]);
			feature.issueByNumber.set(doc.number, doc);
		}
		feature.issues.push(doc);
	}
	return feature;
}

/** 解析 --dir：支持功能目录名、相对路径与绝对路径。 */
function resolveFeatureDirectory(root: string, feature: string): string {
	const cleaned = feature.trim().replace(/[\\/]+$/, "");
	if (!cleaned) throw new UsageError("--dir 需要一个功能目录名或路径");
	if (isAbsolute(cleaned)) return resolve(cleaned);
	const normalized = cleaned
		.replace(/\\/g, "/")
		.replace(/^\.\//, "")
		.replace(/^\.scratch\//, "");
	return resolve(root, ".scratch", normalized);
}

async function resolveFeatureDirectories(
	root: string,
	feature: string | undefined,
): Promise<string[]> {
	if (feature !== undefined) {
		const directory = resolveFeatureDirectory(root, feature);
		if (!existsSync(directory) || !statSync(directory).isDirectory()) {
			throw new UsageError(`--dir 指定的功能目录不存在：${directory}`);
		}
		return [directory];
	}
	const scratchDir = join(root, ".scratch");
	if (!existsSync(scratchDir) || !statSync(scratchDir).isDirectory()) {
		return [];
	}
	const entries = await readdir(scratchDir, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(scratchDir, entry.name))
		.sort((left, right) => left.localeCompare(right));
}

const HELP_TEXT = `${USAGE}\n检查 .scratch 下规格与议题的状态、阻塞引用、规格终态与验收勾选。`;

/** 输出帮助并退出：`--json` 时 stdout 只有一行 `{ ok: true, help }`。 */
function printHelp(json: boolean): never {
	if (json) {
		writeStdout(`${JSON.stringify({ ok: true, help: HELP_TEXT })}\n`);
	} else {
		writeStdout(`${HELP_TEXT}\n`);
	}
	process.exit(0);
}

/** 解析参数；返回 --dir 取值与是否 --json。 */
function parseArguments(
	argv: readonly string[],
	json: boolean,
): {
	json: boolean;
	feature?: string;
} {
	const { args } = parseJsonFlag(argv);
	let feature: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "--help" || arg === "-h") {
			printHelp(json);
		}
		if (arg === "--dir") {
			const value = args[index + 1];
			if (!value) throw new UsageError("--dir 缺少取值");
			feature = value;
			index += 1;
			continue;
		}
		if (arg.startsWith("--dir=")) {
			feature = arg.slice("--dir=".length);
			continue;
		}
		throw new UsageError(`未知参数：${arg}`);
	}
	return { json, feature };
}

function parseArgumentsOrExit(
	argv: readonly string[],
	json: boolean,
): {
	json: boolean;
	feature?: string;
} {
	try {
		return parseArguments(argv, json);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		usageError(json, `工单检查器参数错误：${message}`, USAGE);
	}
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const { json } = parseJsonFlag(argv);
	const parsed = parseArgumentsOrExit(argv, json);
	const reporter = createReporter({ json: parsed.json });
	const root = resolveRootDir();

	let directories: string[];
	try {
		directories = await resolveFeatureDirectories(root, parsed.feature);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		usageError(parsed.json, `工单检查器参数错误：${message}`, USAGE);
	}

	const features: ScannedFeature[] = [];
	for (const directory of directories) {
		features.push(await scanFeature(root, directory));
	}

	const violations: Violation[] = [];
	for (const feature of features) {
		if (feature.spec) {
			violations.push(...applyStatus(feature.spec));
		}
		for (const issue of feature.issues) {
			violations.push(...applyStatus(issue));
		}
	}
	for (const feature of features) {
		for (const issue of feature.issues) {
			violations.push(...validateIssueRules(issue, feature));
		}
		violations.push(...validateSpecTerminal(feature));
	}
	violations.sort(
		(left, right) =>
			left.file.localeCompare(right.file) || left.line - right.line,
	);

	const documentCount = features.reduce(
		(total, feature) => total + feature.issues.length + (feature.spec ? 1 : 0),
		0,
	);
	if (violations.length === 0) {
		reporter.ok(
			"工单检查通过",
			`扫描 ${features.length} 个功能目录、${documentCount} 个文件`,
		);
		reporter.finish({ ok: true, violations: [] });
	}

	reporter.fail("工单检查未通过", `${violations.length} 个违规`);
	for (const violation of violations) {
		reporter.fail(
			`${violation.file}:${violation.line} ${violation.code}`,
			violation.message,
			violation.fix,
		);
	}
	reporter.finish({ ok: false, violations });
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	const json = process.argv.includes("--json");
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`工单检查执行失败：${message}\n`);
	}
	process.exit(1);
});
