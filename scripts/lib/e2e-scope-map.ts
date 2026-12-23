/**
 * 路径 → E2E 段落映射的唯一数据源。
 *
 * 段落 ID 等于 `tests/e2e/<id>.spec.ts` 的文件名（去扩展名）。规则按顺序匹配，
 * 首个命中的规则决定该路径的范围；`E2E_SCOPE_FALLBACK` 处理未显式命中的路径：
 * 一律全量（安全兜底）。只有明确的文档/议题目录（`docs/**`、`.scratch/**`、
 * 任意 `*.md`、`LICENSE*`）由显式规则判定为「不需要 E2E」。
 *
 * 完整性由 `tests/tools/e2e-scope.test.ts` 守住：枚举 tests/e2e 与 apps/**、packages/**
 * 的真实文件，不依赖本文件的内部函数，只通过 `--list` 与 `--stdin` 的输出断言。
 */

/** 当前存在的全部 E2E 段落，顺序即输出顺序。 */
export const E2E_SEGMENTS = [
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
] as const;

export type E2eSegment = (typeof E2E_SEGMENTS)[number];

/** 一个路径的结果：全部段落、不需要 E2E、或指定段落集合。 */
export type E2eScope = "all" | "none" | readonly E2eSegment[];

export interface E2eScopeRule {
	/** 规则标识，出现在 `--list` 与 `--stdin --json` 的 assignments 中。 */
	id: string;
	/** 面向维护者的中文说明。 */
	description: string;
	/** 简单 glob：`*` 匹配单层路径内字符，`**` 跨层，`?` 匹配单个字符。 */
	patterns: readonly string[];
	/** 命中后必须运行的段落。 */
	scope: E2eScope;
}

export interface E2eScopeFallback {
	pattern: string;
	scope: "all" | "none";
}

/**
 * 映射规则。顺序敏感：更具体的规则必须排在更宽泛的规则前面
 * （例如归档任务组件排在 `components/drive/**` 之前，WebDAV 设置页排在设置页规则之前）。
 */
export const E2E_SCOPE_RULES: readonly E2eScopeRule[] = [
	{
		id: "docs",
		description: "纯文档与议题目录：不影响运行时行为，不要求 E2E。",
		patterns: ["**/*.md", "docs/**", ".scratch/**", "LICENSE", "LICENSE*"],
		scope: "none",
	},
	{
		id: "rag-eval",
		description: "RAG 评测脚本、题集、工具与机制测试及独立工作流。",
		patterns: [
			"scripts/eval-rag.ts",
			"scripts/eval-rag-calibrate.ts",
			"scripts/evals/**",
			"tests/tools/rag-eval.test.ts",
			"apps/server/tests/ai-rag-mechanics.test.ts",
			".env.eval.example",
			".github/workflows/rag-eval.yml",
		],
		scope: ["11-ai-rag"],
	},
	{
		id: "e2e-infra",
		description: "E2E 测试基建与配置：改动可能影响全部段落，必须运行全部 E2E。",
		patterns: [
			"tests/e2e/**",
			"playwright.config.ts",
			"scripts/run-playwright.ts",
			"scripts/verify-e2e.ts",
			"**/tsconfig*.json",
			".github/workflows/*e2e*.yml",
		],
		scope: "all",
	},
	{
		id: "upload-data-plane",
		description: "上传数据面：文件字节流、Range、CORS 与 Cookie。",
		patterns: ["apps/server/src/data-plane.ts"],
		scope: ["03-upload", "08-domain-free-proxy", "10-upload-recovery"],
	},
	{
		id: "same-origin-proxy",
		description:
			"同源代理：同时承载文件上传数据面、WebDAV 与 MCP 双入口（/mcp、/api/mcp），变更需要并集验证四段。",
		patterns: [
			"apps/web/src/proxy.ts",
			"apps/web/src/lib/api-proxy.ts",
			"apps/web/src/app/api/**",
		],
		scope: [
			"03-upload",
			"08-domain-free-proxy",
			"10-upload-recovery",
			"12-mcp-server",
		],
	},
	{
		id: "upload-cleanup",
		description: "上传会话清理：既是上传逻辑，也是后台清理任务。",
		patterns: ["packages/api/src/uploads/cleanup.ts"],
		scope: ["03-upload", "05-archive", "10-upload-recovery"],
	},
	{
		id: "upload-core",
		description: "上传与分片核心：租约、分片、完成、恢复与配额。",
		patterns: [
			"packages/api/src/uploads.ts",
			"packages/api/src/uploads/**",
			"packages/api/src/routers/uploads.ts",
			"packages/api/src/lib/quota.ts",
			"apps/web/src/lib/upload-*.ts",
			"apps/web/src/components/upload/**",
		],
		scope: ["03-upload", "10-upload-recovery"],
	},
	{
		id: "auth-otp",
		description: "认证、会话、密码、邀请与一次性验证码（OTP）。",
		patterns: [
			"packages/auth/**",
			"packages/api/src/routers/auth.ts",
			"packages/api/src/lib/otp.ts",
			"packages/api/src/lib/passwords.ts",
			"packages/api/src/lib/rate-limit.ts",
			"packages/db/src/schema/auth.ts",
			"apps/web/src/app/(auth)/**",
			"apps/web/src/components/auth/**",
		],
		scope: ["01-auth", "09-otp-flows"],
	},
	{
		id: "share",
		description: "分享与公开链接：链接、密码、有效期与匿名访问。",
		patterns: [
			"packages/api/src/routers/shares.ts",
			"packages/api/src/lib/shares.ts",
			"packages/api/src/share-access.ts",
			"apps/web/src/app/s/**",
			"apps/web/src/app/(drive)/shares/**",
			"apps/web/src/components/shares/**",
			"apps/web/src/lib/share-*.ts",
		],
		scope: ["04-share"],
	},
	{
		id: "webdav",
		description: "WebDAV 服务端点、凭据与设置页。",
		patterns: [
			"apps/server/src/webdav.ts",
			"apps/server/src/webdav-lock-store.ts",
			"packages/api/src/webdav.ts",
			"packages/api/src/webdav/**",
			"packages/api/src/routers/webdav.ts",
			"apps/web/src/app/(drive)/settings/webdav/**",
			"apps/web/src/components/settings/webdav-view.tsx",
		],
		scope: ["06-webdav"],
	},
	{
		id: "mcp",
		description:
			"MCP 接入：凭据控制面、路径沙箱、读写与语义检索工具、/mcp 协议处理，以及 MCP 接入设置页。",
		patterns: [
			"packages/api/src/mcp.ts",
			"packages/api/src/mcp/**",
			"packages/api/src/routers/mcp.ts",
			"apps/web/src/app/(drive)/settings/mcp/**",
			"apps/web/src/components/settings/*mcp*",
		],
		scope: ["12-mcp-server"],
	},
	{
		id: "ai-shared",
		description:
			"AI 深度模块与索引 schema：Web 私有文档问答与 MCP 语义检索共享，变更需要同时验证两段。",
		patterns: [
			"packages/api/src/ai.ts",
			"packages/api/src/ai/**",
			"packages/api/src/routers/ai.ts",
			"packages/db/src/schema/ai.ts",
		],
		scope: ["11-ai-rag", "12-mcp-server"],
	},
	{
		id: "ai-rag",
		description:
			"AI 私有文档问答前端：模型配置、全局问答抽屉、索引状态与引用定位。",
		patterns: [
			"apps/web/src/components/ai/**",
			"apps/web/src/components/admin/ai-config-view*",
			"apps/web/src/app/(drive)/admin/ai/**",
			"apps/web/src/components/drive/ai-index-badge.tsx",
			"apps/web/src/lib/ai-*.ts",
			"apps/web/src/lib/preview-citation.ts",
		],
		scope: ["11-ai-rag"],
	},
	{
		id: "admin",
		description: "管理员治理页：邀请、SMTP、审计与管理员管理。",
		patterns: [
			"packages/api/src/routers/admin.ts",
			"apps/web/src/app/(drive)/admin/**",
			"apps/web/src/components/admin/**",
		],
		scope: ["07-admin-storage", "09-otp-flows"],
	},
	{
		id: "settings-shared",
		description:
			"设置页共享样式：个人资料、WebDAV 与 MCP 接入页共用，变更需要同时验证管理设置、账号流程与 MCP 接入。",
		patterns: ["apps/web/src/components/settings/settings.module.css"],
		scope: ["07-admin-storage", "09-otp-flows", "12-mcp-server"],
	},
	{
		id: "settings",
		description: "全局设置与个人资料：SMTP 配置、配额与邮箱修改。",
		patterns: [
			"packages/api/src/routers/settings.ts",
			"packages/api/src/lib/settings.ts",
			"apps/web/src/app/(drive)/settings/profile/**",
			"apps/web/src/components/settings/profile-view.tsx",
		],
		scope: ["07-admin-storage", "09-otp-flows"],
	},
	{
		id: "storage",
		description: "存储适配器、连接管理、审计日志与存储设置页。",
		patterns: [
			"packages/storage/**",
			"packages/api/src/routers/storage.ts",
			"packages/api/src/routers/audit.ts",
			"packages/api/src/lib/audit.ts",
			"apps/server/src/storage-root.ts",
			"apps/web/src/app/(drive)/storage/**",
			"apps/web/src/components/storage/**",
		],
		scope: ["07-admin-storage"],
	},
	{
		id: "archive",
		description:
			"后台任务：Worker（ZIP、缩略图、同步、清理）、归档/同步深模块与归档任务 UI。",
		patterns: [
			"apps/server/src/worker.ts",
			"packages/api/src/archives.ts",
			"packages/api/src/archives/**",
			"packages/api/src/sync.ts",
			"packages/api/src/sync/**",
			"packages/api/src/routers/archives.ts",
			"apps/web/src/components/drive/archive-tasks.*",
		],
		scope: ["05-archive"],
	},
	{
		id: "files",
		description: "文件、文件夹、回收站、搜索与收藏。",
		patterns: [
			"packages/api/src/routers/files.ts",
			"packages/api/src/routers/search.ts",
			"packages/api/src/routers/trash.ts",
			"packages/api/src/lib/nodes.ts",
			"packages/api/src/lib/trash.ts",
			"packages/api/src/lib/names.ts",
			"apps/web/src/app/(drive)/files/**",
			"apps/web/src/app/(drive)/favorites/**",
			"apps/web/src/app/(drive)/recent/**",
			"apps/web/src/app/(drive)/search/**",
			"apps/web/src/app/(drive)/trash/**",
			"apps/web/src/components/drive/**",
			"apps/web/src/components/trash/**",
			"apps/web/src/components/preview/**",
			"apps/web/src/lib/file-kinds.ts",
		],
		scope: ["02-files"],
	},
];

/**
 * 未命中任何规则时的兜底。
 *
 * 默认是全量（安全兜底）：新增的顶层包/目录、脚本、CI 配置、根配置在没被显式
 * 映射之前一律要求全部 E2E，漏测是响亮的而不是安静的。只有 `docs` 规则列出的
 * 文档/议题目录才是 `none`。
 */
export const E2E_SCOPE_FALLBACK: readonly E2eScopeFallback[] = [
	{ pattern: "**", scope: "all" },
];

/** 把任意输入路径规范化为仓库相对的 POSIX 形式（反斜杠 → 正斜杠，去掉 `./`）。 */
export function normalizeScopePath(input: string): string {
	let normalized = input.trim().replace(/\\/g, "/");
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	return normalized;
}

function escapeRegExpCharacter(character: string): string {
	return /[.*+?^${}()|[\]\\]/.test(character) ? `\\${character}` : character;
}

/** 把简单 glob 编译为锚定正则（只支持 `**`、`*`、`?`）。 */
export function globToRegExp(pattern: string): RegExp {
	let source = "";
	for (let index = 0; index < pattern.length; index += 1) {
		const character = pattern[index] ?? "";
		if (character === "*") {
			if (pattern[index + 1] === "*") {
				index += 1;
				if (pattern[index + 1] === "/") {
					index += 1;
					source += "(?:.*/)?";
				} else {
					source += ".*";
				}
			} else {
				source += "[^/]*";
			}
			continue;
		}
		if (character === "?") {
			source += "[^/]";
			continue;
		}
		source += escapeRegExpCharacter(character);
	}
	return new RegExp(`^${source}$`);
}

const RULE_ENTRIES = E2E_SCOPE_RULES.map((rule) => ({
	rule,
	matchers: rule.patterns.map((pattern) => globToRegExp(pattern)),
}));

const FALLBACK_ENTRIES = E2E_SCOPE_FALLBACK.map((entry) => ({
	entry,
	matcher: globToRegExp(entry.pattern),
}));

export interface E2eMatchedScope {
	/** 命中的规则 id；兜底命中时为 null。 */
	rule: string | null;
	scope: E2eScope;
}

/** 解析单个规范化路径的映射结果：显式规则优先，其次兜底（当前兜底覆盖全部路径）。 */
export function matchScope(path: string): E2eMatchedScope {
	for (const { rule, matchers } of RULE_ENTRIES) {
		if (matchers.some((matcher) => matcher.test(path))) {
			return { rule: rule.id, scope: rule.scope };
		}
	}
	for (const { entry, matcher } of FALLBACK_ENTRIES) {
		if (matcher.test(path)) {
			return { rule: null, scope: entry.scope };
		}
	}
	return { rule: null, scope: "none" };
}

function scopeSegments(scope: E2eScope): E2eSegment[] {
	if (scope === "none") return [];
	if (scope === "all") return [...E2E_SEGMENTS];
	return E2E_SEGMENTS.filter((segment) => scope.includes(segment));
}

export interface E2eScopeAssignment {
	file: string;
	rule: string | null;
	segments: E2eSegment[];
}

export interface E2eScopeDecision {
	mode: "none" | "subset" | "all";
	segments: E2eSegment[];
	files: string[];
	assignments: E2eScopeAssignment[];
}

/** 对一组变更路径计算必须运行的 E2E 段落（去重、保持段落顺序）。 */
export function scopeForPaths(paths: readonly string[]): E2eScopeDecision {
	const files: string[] = [];
	const seen = new Set<string>();
	for (const input of paths) {
		const normalized = normalizeScopePath(input);
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		files.push(normalized);
	}

	const assignments: E2eScopeAssignment[] = files.map((file) => {
		const matched = matchScope(file);
		return { file, rule: matched.rule, segments: scopeSegments(matched.scope) };
	});

	let forceAll = false;
	const required = new Set<E2eSegment>();
	for (const assignment of assignments) {
		if (assignment.segments.length === E2E_SEGMENTS.length) forceAll = true;
		for (const segment of assignment.segments) required.add(segment);
	}

	const segments = forceAll
		? [...E2E_SEGMENTS]
		: E2E_SEGMENTS.filter((segment) => required.has(segment));
	const mode: E2eScopeDecision["mode"] =
		segments.length === 0
			? "none"
			: segments.length === E2E_SEGMENTS.length
				? "all"
				: "subset";

	return { mode, segments, files, assignments };
}

/** 映射表的机器可读形态（`--list` 输出，供完整性测试与人工审阅）。 */
export interface E2eScopeMap {
	ok: true;
	segments: E2eSegment[];
	rules: {
		id: string;
		description: string;
		patterns: string[];
		scope: "all" | "none" | E2eSegment[];
	}[];
	fallback: { pattern: string; scope: "all" | "none" }[];
}

/** 生成 `--list` 的映射表 JSON。 */
export function describeScopeMap(): E2eScopeMap {
	return {
		ok: true,
		segments: [...E2E_SEGMENTS],
		rules: E2E_SCOPE_RULES.map((rule) => ({
			id: rule.id,
			description: rule.description,
			patterns: [...rule.patterns],
			scope: typeof rule.scope === "string" ? rule.scope : [...rule.scope],
		})),
		fallback: E2E_SCOPE_FALLBACK.map((entry) => ({ ...entry })),
	};
}
