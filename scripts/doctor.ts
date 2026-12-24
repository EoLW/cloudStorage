import { existsSync } from "node:fs";
import { runAiDoctor } from "./lib/ai-doctor";
import { createReporter, parseJsonFlag, usageError } from "./lib/cli";
import { envValue, resolveEnv, resolveRootDir } from "./lib/env";
import { bunExecutable, runCommand } from "./lib/exec";
import { checkPort, inspectDatabase, inspectRedis } from "./lib/preflight";
import { writeStderr, writeStdout } from "./lib/stdio";

type DoctorStatus = "ok" | "warn" | "fail";

interface DoctorCheck {
	id: string;
	label: string;
	critical: boolean;
	status: DoctorStatus;
	detail: string;
	fix?: string;
}

const REQUIRED_ENV_KEYS = [
	"DATABASE_URL",
	"REDIS_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_ENCRYPTION_KEY",
] as const;

const SECRET_KEYS = new Set(["BETTER_AUTH_SECRET", "STORAGE_ENCRYPTION_KEY"]);
const MIN_SECRET_LENGTH = 32;

const MIN_BUN = [1, 3, 0];
const MIN_NODE = [20, 0, 0];

function parseVersion(raw: string): number[] {
	return raw
		.replace(/^v/i, "")
		.split(/[.+-]/)
		.map((part) => Number.parseInt(part, 10))
		.filter((value) => Number.isFinite(value));
}

function versionAtLeast(version: string, minimum: readonly number[]): boolean {
	const parts = parseVersion(version);
	if (parts.length === 0) return false;
	for (let index = 0; index < minimum.length; index += 1) {
		const current = parts[index] ?? 0;
		const expected = minimum[index] ?? 0;
		if (current > expected) return true;
		if (current < expected) return false;
	}
	return true;
}

async function checkRuntime(): Promise<DoctorCheck> {
	const versions = process.versions as Record<string, string | undefined>;
	let bunVersion = versions.bun ?? "";
	if (!bunVersion) {
		try {
			const result = await runCommand(bunExecutable(), ["--version"], {
				mode: "capture",
				timeoutMs: 5_000,
			});
			bunVersion = result.stdout.trim();
		} catch {
			bunVersion = "";
		}
	}
	let nodeVersion = "";
	try {
		const result = await runCommand("node", ["--version"], {
			mode: "capture",
			timeoutMs: 5_000,
		});
		nodeVersion = result.stdout.trim();
	} catch {
		nodeVersion = "";
	}
	const bunOk = Boolean(bunVersion) && versionAtLeast(bunVersion, MIN_BUN);
	const nodeOk = Boolean(nodeVersion) && versionAtLeast(nodeVersion, MIN_NODE);
	return {
		id: "runtime",
		label: "运行时",
		critical: true,
		status: bunOk && nodeOk ? "ok" : "fail",
		detail: `Bun ${bunVersion || "未检测到"} / Node ${nodeVersion || "未检测到"}`,
		fix: !bunOk
			? "安装 Bun 1.4.5：bun upgrade（或在 https://bun.sh 安装）"
			: !nodeOk
				? "安装 Node.js 22 LTS（最低 20）：见 README 环境要求"
				: undefined,
	};
}

function checkEnv(env: Record<string, string>): DoctorCheck {
	const missing = REQUIRED_ENV_KEYS.filter((key) => !envValue(env, key));
	const tooShort = REQUIRED_ENV_KEYS.filter((key) => {
		if (!SECRET_KEYS.has(key)) return false;
		const value = envValue(env, key);
		return Boolean(value) && value.length < MIN_SECRET_LENGTH;
	});
	const ok = missing.length === 0 && tooShort.length === 0;
	const details: string[] = [];
	if (missing.length > 0) details.push(`缺少：${missing.join("、")}`);
	if (tooShort.length > 0) {
		details.push(`长度不足 ${MIN_SECRET_LENGTH} 字符：${tooShort.join("、")}`);
	}
	return {
		id: "env",
		label: "环境变量",
		critical: true,
		status: ok ? "ok" : "fail",
		detail: ok
			? `${REQUIRED_ENV_KEYS.length} 项必填项已配置（根 .env 或进程环境）`
			: details.join("；"),
		fix: ok
			? undefined
			: [
					missing.length > 0 ? `在根目录 .env 补齐：${missing.join("、")}` : "",
					tooShort.length > 0
						? `重新生成至少 ${MIN_SECRET_LENGTH} 字符的：${tooShort.join("、")}`
						: "",
					"参考 .env.schema，或运行 bun run setup -- install 生成根 .env",
				]
					.filter(Boolean)
					.join("；"),
	};
}

export async function runDoctor(root: string): Promise<DoctorCheck[]> {
	const env = resolveEnv(root);
	const checks: DoctorCheck[] = [];

	checks.push(await checkRuntime());
	checks.push(checkEnv(env));

	const database = await inspectDatabase(root, env);
	if (database.ok) {
		checks.push({
			id: "database",
			label: "数据库",
			critical: true,
			status: "ok",
			detail: database.detail,
		});
	} else {
		const problem = database.problems[0];
		checks.push({
			id: "database",
			label: "数据库",
			critical: true,
			status: "fail",
			detail: problem?.message ?? "数据库不可用",
			fix: problem?.fix,
		});
	}

	const extensions = database.extensions;
	const extensionFix = extensions.problems
		.map((item) => item.fix)
		.filter(Boolean)
		.join("；");
	checks.push({
		id: "pg_extensions",
		label: "数据库扩展",
		critical: true,
		status: extensions.ok ? "ok" : "fail",
		detail: extensions.detail,
		fix: extensions.ok ? undefined : extensionFix || undefined,
	});

	const migrations = database.migrations;
	const migrationProblem = migrations.problems[0];
	checks.push({
		id: "migrations",
		label: "迁移",
		critical: true,
		status: migrations.ok ? "ok" : "fail",
		detail: migrations.detail,
		fix: migrations.ok ? undefined : migrationProblem?.fix,
	});

	const redisUrl = envValue(env, "REDIS_URL");
	if (!redisUrl) {
		checks.push({
			id: "cache",
			label: "缓存",
			critical: true,
			status: "fail",
			detail: "未配置 REDIS_URL",
			fix: "在根目录 .env 设置 REDIS_URL=redis://127.0.0.1:6379；或运行 bun run setup -- install",
		});
	} else {
		const redis = await inspectRedis(redisUrl);
		checks.push({
			id: "cache",
			label: "缓存",
			critical: true,
			status: redis.ok ? "ok" : "fail",
			detail: redis.ok
				? "Redis 连接正常（PING）"
				: `Redis 不可用：${redis.error ?? "未知原因"}`,
			fix: redis.ok
				? undefined
				: "启动本机缓存容器：docker start redis-dev；并确认根 .env 的 REDIS_URL",
		});
		if (redis.ok) {
			checks.push({
				id: "redis_policy",
				label: "Redis 淘汰策略",
				critical: false,
				...redis.policy,
			});
		}
	}

	const apiPort = Number.parseInt(envValue(env, "PORT", "3000"), 10) || 3000;
	const webPort =
		Number.parseInt(envValue(env, "WEB_PORT", "3001"), 10) || 3001;
	const [apiListening, webListening] = await Promise.all([
		checkPort(apiPort),
		checkPort(webPort),
	]);
	const portStatus = apiListening && webListening ? "ok" : "warn";
	checks.push({
		id: "ports",
		label: "端口",
		critical: false,
		status: portStatus,
		detail: `API ${apiPort} ${apiListening ? "监听中" : "未监听"}；Web ${webPort} ${
			webListening ? "监听中" : "未监听"
		}`,
		fix:
			portStatus === "ok"
				? undefined
				: "需要开发栈时运行 bun run dev（Web :3001 + API :3000）；E2E 还需 bun run dev:worker",
	});

	let playwrightInstalled = false;
	let playwrightDetail = "未安装 @playwright/test";
	let playwrightFix = "运行 bun install，然后 bunx playwright install chromium";
	try {
		const playwright = await import("@playwright/test");
		const executablePath = playwright.chromium.executablePath();
		playwrightInstalled = Boolean(executablePath) && existsSync(executablePath);
		playwrightDetail = playwrightInstalled
			? `chromium 已安装（${executablePath}）`
			: "chromium 未安装";
		playwrightFix = "安装浏览器：bunx playwright install chromium";
	} catch (error) {
		playwrightDetail = `Playwright 不可用：${
			error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error)
		}`;
	}
	checks.push({
		id: "playwright",
		label: "Playwright",
		critical: false,
		status: playwrightInstalled ? "ok" : "warn",
		detail: playwrightDetail,
		fix: playwrightInstalled ? undefined : playwrightFix,
	});

	return checks;
}

const USAGE = "用法：bun run doctor [--json]";
const AI_USAGE = "用法：bun run doctor -- --ai [--json]";

async function main(): Promise<void> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	if (args.includes("--ai")) {
		const remaining = args.filter((arg) => arg !== "--ai");
		if (remaining.length > 0) {
			usageError(json, "AI 诊断包含未知参数", AI_USAGE);
		}
		if (args.length > 1) {
			usageError(json, "重复参数：--ai", AI_USAGE);
		}
		const reporter = createReporter({ json });
		const root = resolveRootDir();
		const result = await runAiDoctor(root, resolveEnv(root));
		for (const check of result.checks) {
			if (check.status === "ok") {
				reporter.ok(check.label, check.detail);
			} else if (check.status === "warn") {
				reporter.warn(check.label, check.detail, check.fix);
			} else {
				reporter.fail(check.label, check.detail, check.fix);
			}
		}
		if (result.indexes && result.indexes.recentFailed.length > 0) {
			reporter.info("");
			reporter.info("最近失败索引明细：");
			for (const item of result.indexes.recentFailed) {
				reporter.info(
					`- ${item.nodeName || item.nodeId}（${item.nodeId}）${
						item.error ? `：${item.error}` : "：无错误详情"
					}（${item.updatedAt}）`,
				);
			}
		}
		reporter.info("");
		reporter.info(
			`AI 诊断结果：通过 ${result.summary.ok}/${result.summary.total} 项，警告 ${result.summary.warnings} 项，失败 ${result.summary.failed} 项`,
		);
		reporter.info(
			result.ok
				? "AI 诊断完成。"
				: "AI 诊断存在失败项，请按修复命令处理后重试。",
		);
		reporter.finish({ ...result });
		return;
	}
	if (args.length > 0) {
		usageError(json, `未知参数：${args[0]}`, USAGE);
	}
	const reporter = createReporter({ json });
	const root = resolveRootDir();
	const checks = await runDoctor(root);

	for (const check of checks) {
		if (check.status === "ok") {
			reporter.ok(check.label, check.detail);
		} else if (check.status === "warn") {
			reporter.warn(check.label, check.detail, check.fix);
		} else {
			reporter.fail(check.label, check.detail, check.fix);
		}
	}

	const okCount = checks.filter((check) => check.status === "ok").length;
	const warnings = checks.filter((check) => check.status === "warn").length;
	const failed = checks.filter((check) => check.status === "fail").length;
	const criticalFailed = checks.filter(
		(check) => check.critical && check.status === "fail",
	);
	reporter.info("");
	reporter.info(
		`自检结果：通过 ${okCount}/${checks.length} 项，警告 ${warnings} 项，失败 ${failed} 项`,
	);
	if (criticalFailed.length === 0) {
		reporter.info("关键项全部正常。");
	} else {
		reporter.info(
			`还有 ${criticalFailed.length} 个关键项需要处理，请按上面的修复命令逐项处理。`,
		);
	}
	reporter.finish({
		ok: criticalFailed.length === 0,
		checks,
		summary: {
			total: checks.length,
			ok: okCount,
			warnings,
			failed,
		},
	});
}

void main().catch((error: unknown) => {
	if (process.argv.slice(2).includes("--ai")) {
		const json = process.argv.includes("--json");
		const message = "AI 诊断执行失败，请检查本地环境与数据库配置";
		if (json) {
			writeStdout(
				`${JSON.stringify({ ok: false, mode: "ai", error: message })}\n`,
			);
		} else {
			writeStderr(`${message}\n`);
		}
		process.exit(1);
	}
	const message = error instanceof Error ? error.message : String(error);
	const json = process.argv.includes("--json");
	if (json) {
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`环境自检执行失败：${message.split(/\r?\n/)[0]}\n`);
	}
	process.exit(1);
});
