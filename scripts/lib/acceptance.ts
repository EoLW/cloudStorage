import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type acceptanceEnv, requireCredentials } from "./acceptance-env";
import {
	databaseConfig,
	detectDriver,
	type gitInfo,
	latestArchive,
	restoreCommand,
} from "./db-backup";
import { readRootEnv, resolveEnv } from "./env";
import { inspectRedis } from "./preflight";
import type { OptionReader } from "./tool-options";

/** 生成供报告、沙箱目录和临时凭据共同使用的运行编号。 */
export const newRunId = () =>
	new Date().toISOString().replace(/[-:.]/g, "") +
	"-" +
	crypto.randomUUID().slice(0, 8);
type Config = ReturnType<typeof acceptanceEnv>;
type Check = { name: string; ok: boolean; warning?: boolean; detail: string };

function localHost(host: string) {
	return ["127.0.0.1", "localhost", "::1", "[::1]"].includes(
		host.toLowerCase(),
	);
}

/** 与 Vitest 的选库规则保持一致，拒绝能覆盖主机、端口或库名的查询参数。 */
function databaseTarget(input: string | undefined, key: string) {
	try {
		const url = new URL(input?.trim() ?? "");
		const database = decodeURIComponent(url.pathname.slice(1));
		const host = decodeURIComponent(url.hostname)
			.toLowerCase()
			.replace(/\.$/, "");
		const port = Number(url.port || 5432);
		if (
			!["postgres:", "postgresql:"].includes(url.protocol) ||
			!host ||
			!port ||
			!database ||
			database.includes("\0") ||
			database.includes("/") ||
			["host", "hostaddr", "port", "database", "dbname"].some((param) =>
				url.searchParams.has(param),
			)
		)
			throw new Error();
		return {
			host: localHost(host) ? "localhost" : host,
			port,
			database,
			path: url.pathname,
		};
	} catch {
		throw new Error(
			`请为 ${key} 配置主机、端口和库名明确的 PostgreSQL 地址，禁止通过查询参数覆盖连接目标`,
		);
	}
}

function verifyIsolation(root: string) {
	const fileEnv = readRootEnv(root);
	// 分别检查两个来源，避免终端覆盖值掩盖根配置中的主库开关。
	if (
		fileEnv.CLOUDSTORAGE_TEST_USE_PRIMARY_DB === "1" ||
		process.env.CLOUDSTORAGE_TEST_USE_PRIMARY_DB === "1"
	)
		throw new Error(
			"验收禁止在主库运行验证链，请移除根 .env 和进程环境中的 CLOUDSTORAGE_TEST_USE_PRIMARY_DB=1 并使用隔离测试库",
		);
	const env = { ...fileEnv, ...process.env };
	const primary = databaseTarget(env.DATABASE_URL, "DATABASE_URL");
	if (env.TEST_DATABASE_URL?.trim()) {
		const test = databaseTarget(env.TEST_DATABASE_URL, "TEST_DATABASE_URL");
		if (
			test.host === primary.host &&
			test.port === primary.port &&
			test.database === primary.database
		)
			throw new Error(
				"TEST_DATABASE_URL 与主库指向同一数据库，请改用独立、已迁移的测试库",
			);
		return "已指定独立 TEST_DATABASE_URL";
	}
	// Vitest 使用 decodeURI 派生库名，必须与客户端解码结果一致，且不能触发 PostgreSQL 标识符截断。
	const name = decodeURI(primary.path.slice(1));
	if (name !== primary.database || Buffer.byteLength(`${name}_test`) > 63)
		throw new Error(
			"无法安全派生隔离库，请使用 TEST_DATABASE_URL 指定独立、已迁移的测试库",
		);
	return "验证链将使用派生的 _test 隔离库";
}

/** 只读取本机验收栈的 Redis 策略，检查失败不影响验收退出码。 */
async function redisPolicy(
	root: string,
	config: Config,
	dbHost: string,
): Promise<Check | undefined> {
	if (
		![new URL(config.web).hostname, new URL(config.api).hostname, dbHost].every(
			localHost,
		)
	)
		return;
	const url = resolveEnv(root).REDIS_URL;
	if (!url || !localHost(URL.parse(url)?.hostname ?? "")) return;
	const result = await inspectRedis(url);
	return {
		name: "本机 Redis 内存策略",
		ok: true,
		warning: !result.ok || result.policy.status === "warn",
		detail: result.ok
			? result.policy.detail
			: "无法读取 maxmemory-policy，请人工确认设为 noeviction",
	};
}

/** 验收前只读检查，无需登录、建库或创建备份目录。 */
export async function preflight(
	root: string,
	config: Config,
	get: OptionReader,
	has: (key: string) => boolean,
) {
	const checks: Check[] = [];
	async function check(name: string, operation: () => Promise<string>) {
		try {
			checks.push({ name, ok: true, detail: await operation() });
		} catch (error) {
			checks.push({
				name,
				ok: false,
				detail: error instanceof Error ? error.message : "检查失败",
			});
		}
	}
	await check("Web 首页", async () => {
		const response = await fetch(config.web, {
			signal: AbortSignal.timeout(15000),
		}).catch(() => null);
		if (!response) throw new Error("目标 Web 不可达，请检查地址和服务状态");
		await response.body?.cancel();
		if (!response.ok || new URL(response.url).origin !== config.web)
			throw new Error(`首页不可用或跨域跳转，HTTP ${response.status}`);
		return `HTTP ${response.status}`;
	});
	await check("API 健康", async () => {
		const response = await fetch(`${config.api}/health`, {
			redirect: "error",
			signal: AbortSignal.timeout(10000),
		}).catch(() => null);
		if (!response) throw new Error("健康接口不可达");
		const body = (await response.json().catch(() => null)) as Record<
			string,
			unknown
		> | null;
		const failed = ["database", "redis", "storage", "queue"].filter(
			(key) => body?.[key] !== true,
		);
		if (response.status !== 200 || body?.status !== "ok" || failed.length)
			throw new Error(
				"健康检查降级，HTTP " +
					response.status +
					"，异常组件 " +
					failed.join("、"),
			);
		return "数据库、Redis、存储和队列均正常";
	});
	if (!has("skip-browser") || has("with-smoke"))
		await check("验收账号", async () => {
			requireCredentials(config);
			return config.summary.password;
		});
	if (has("with-verify"))
		await check("验证链隔离库", async () => verifyIsolation(root));
	let dbHost = "";
	if (!has("skip-backup"))
		await check("备份驱动", async () => {
			const db = databaseConfig(root, (key) =>
				get(key === "dir" ? "backup-dir" : key),
			);
			if (!localHost(new URL(config.web).hostname) && localHost(db.host))
				throw new Error(
					`目标 Web 为远程地址，但 DATABASE_URL 指向本机数据库（${db.host}）。请在线上宿主机备份后加 --skip-backup 运行，或配置对应的远程 DATABASE_URL`,
				);
			dbHost = db.host;
			const driver = await detectDriver(db, get("driver"));
			const container = driver === "docker" ? ` 容器 ${db.container}` : "";
			return `${driver} ${db.host}:${db.port}/${db.database}${container} 目录 ${db.dir}`;
		});
	if (dbHost) {
		const policy = await redisPolicy(root, config, dbHost);
		if (policy) checks.push(policy);
	}
	return checks;
}

export type Revision = Awaited<ReturnType<typeof gitInfo>>;
export type Backup = { file: string; sha256: string; command: string };
export type Phase = {
	name: string;
	status: "通过" | "失败" | "跳过" | "未执行";
	durationMs: number;
	detail: string;
};
export interface Report {
	runId: string;
	ok: boolean;
	recommendRelease: boolean;
	environment: Config["summary"];
	revision: Revision;
	checks: Check[];
	phases: Phase[];
	backup?: Backup;
	reportDir: string;
	html: string;
	trace: string;
	log: string;
}
/** 将预检、分阶段结果和回滚命令呈现在同一份 Markdown 报告中。 */
export function renderReport(report: Report) {
	const { environment, revision, backup } = report;
	return [
		"# 个人实例预发布验收报告",
		"",
		`运行编号 ${report.runId}`,
		"",
		"**" +
			(report.recommendRelease ? "建议放行" : "暂不建议放行") +
			"**。仅在预检、备份、浏览器和所有选定步骤通过后建议放行。",
		"",
		`- Web ${environment.web}`,
		`- API ${environment.api}`,
		`- 账号 ${environment.username}，密码 ${environment.password}`,
		"- Git " +
			(revision.gitBranch ?? "未知") +
			" / " +
			(revision.gitCommit ?? "未知"),
		"",
		"## 验收结果",
		"",
		"| 阶段 | 结果 | 耗时（毫秒） | 详情 |",
		"| --- | --- | ---: | --- |",
		...report.phases.map(
			(p) =>
				"| " +
				[p.name, p.status, p.durationMs, p.detail.replaceAll("|", "/")].join(
					" | ",
				) +
				" |",
		),
		"",
		...report.checks.map(
			(c) =>
				`- ${c.name} ${c.warning ? "警告" : c.ok ? "通过" : "失败"}，${c.detail}`,
		),
		"",
		"## 数据库备份与回滚",
		"",
		...(backup
			? [
					`归档 ${backup.file}`,
					"",
					`SHA256 ${backup.sha256}`,
					"",
					"确认目标数据库并停止写入后才可执行。此命令只恢复数据库，无法还原磁盘对象或 Redis。",
					"",
					"~~~sh",
					backup.command,
					"~~~",
				]
			: ["本次没有已验证的归档。"]),
		"",
		"## 浏览器证据",
		"",
		"以下位置由浏览器运行时更新，仅失败时保留 Trace。未运行时请勿引用旧结果。",
		"",
		`- HTML ${report.html}`,
		`- Trace ${report.trace}`,
		`- 日志 ${report.log}`,
		"",
	].join("\n");
}

/** 无法识别当前实例时不为探索任务单提供回滚路径。 */
export async function latestBackup(root: string, dir?: string) {
	let config: ReturnType<typeof databaseConfig>;
	try {
		config = databaseConfig(root, (key) => (key === "dir" ? dir : undefined));
	} catch {
		return undefined;
	}
	return latestArchive(config);
}

/** 生成手动探索任务单，只有明确的归档才提供回滚命令。 */
export function brief(
	runId: string,
	web: string,
	git: Revision,
	file?: string,
	command?: string,
) {
	const folder = `__dsh_ui_explore_${runId}`;
	return [
		"# dsh Desktop 探索性 UI 验收任务单",
		"",
		"目标 " +
			web +
			"，Git 分支 " +
			(git.gitBranch ?? "未知") +
			"，commit " +
			(git.gitCommit ?? "未知") +
			"。",
		`最近备份 ${file ?? "未找到，请先由操作者备份"}。`,
		"回滚仅供操作者确认目标和停止写入后使用，严禁自动执行。",
		...(file
			? ["", "~~~sh", command ?? restoreCommand(file), "~~~"]
			: ["没有可用的回滚命令。"]),
		"",
		"优先使用本地浏览器已登录态。需要登录时由操作者通过本地 .env.acceptance.local 的 ACCEPTANCE_USERNAME 和 ACCEPTANCE_PASSWORD 完成。严禁读取到聊天、写入或截图明文密码、令牌与 Cookie。",
		"",
		"## 安全红线",
		"",
		"只创建并操作本次专属目录 " +
			folder +
			"。如已存在则停止。禁止改密、删除用户原有文件、清空全部回收站、修改存储连接或 SMTP、删除管理员。不得更改 AI 配置或签发凭据。结束时仅按本次目录的精确 ID 清理并复查，恢复原主题与缩放。",
		"",
		"## 执行顺序与双引擎分工",
		"",
		"1. 用 chrome-devtools-mcp 记录控制台错误、网络状态码与同源 /api 请求，检查响应式布局、窄屏和宽屏断点、遮挡与横向溢出。记录脱敏证据。",
		"2. 用 @deepseek-ai/dsh-cua-windows 执行真实桌面拖拽上传和系统文件选择器上传，仅使用新建的无敏感内容样本。预览后下载到独立临时目录，在本地校验文件大小和内容，完成后删除本次样本。",
		"3. 用桌面引擎核对暗黑与浅色视觉一致性、右键菜单、弹窗键盘焦点、Tab 与 Esc 行为、窄屏和宽屏缩放。只读体验 AI、MCP、WebDAV 页面，记录卡顿、错误反馈和易用性。",
		"4. 汇总通过、失败、未测项和清理结果。每个缺陷使用以下 Markdown 模板。",
		"",
		"## 缺陷标题",
		"",
		"- 问题等级 P0 / P1 / P2 / P3",
		"- 页面、视口和主题",
		"- 复现步骤",
		"- 期望结果 vs 实际结果",
		"- 脱敏截图路径",
		"- 脱敏控制台／网络报错",
		"",
	].join("\n");
}

/** 将机器可读报告、人工摘要与探索任务单写入同一运行目录。 */
export async function deliver(report: Report, task: string) {
	await mkdir(report.reportDir, { recursive: true });
	for (const [name, text] of [
		["report.json", `${JSON.stringify(report, null, 2)}\n`],
		["report.md", renderReport(report)],
		["dsh-exploratory-brief.md", task],
	] as const) {
		await writeFile(resolve(report.reportDir, name), text, "utf8");
	}
}
