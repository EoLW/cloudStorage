import {
	createReporter,
	EXIT_USAGE,
	formatDuration,
	parseJsonFlag,
} from "./cli";
import { resolveRootDir } from "./env";
import { bunExecutable, runCommand } from "./exec";
import { writeStderr, writeStdout } from "./stdio";

/**
 * 冒烟命令的共用实现：两个正式入口（功能冒烟 / 实机冒烟）只提供配置。
 *
 * 流程固定为：打印前置条件（目标地址、API /health、账号环境变量、数据提醒）→
 * 不可达时给可读原因与修复命令 → `--check-only` 只检查不执行 → 否则以子进程
 * 运行底层冒烟脚本并原样透传退出码。冒烟逻辑本身仍在
 * `apps/server/tests/{feature,live}-smoke.ts`，这里不重复实现。
 *
 * 退出码：0 成功、1 前置条件或冒烟失败、2 参数用法错误。
 */

const DEFAULT_BASE_URL = "http://127.0.0.1:3000";
const HEALTH_TIMEOUT_MS = 5_000;

export interface SmokeConfig {
	/** 公开命令名，用于帮助文本，例如 `smoke` / `smoke:live`。 */
	command: string;
	/** 面向用户的中文名称，例如「功能冒烟」。 */
	label: string;
	/** 底层冒烟脚本（相对仓库根目录）。 */
	script: string;
	/** 需要的账号环境变量。 */
	accountEnv: readonly string[];
	/** 执行前必须让用户知道的数据影响。 */
	dataWarning: string;
}

const ACCOUNT_ENV_NOTE = "账号环境变量（密码需显式设置）：";

function usage(config: SmokeConfig): string {
	return [
		`用法：bun run ${config.command} [--check-only] [--json]`,
		"",
		"  --check-only  只打印并检查前置条件，不执行冒烟",
		"  --json        stdout 只输出一行 JSON（人工可读信息写入 stderr）",
		"  --help, -h    显示本帮助",
		"",
		"环境变量：",
		"  BASE_URL  目标地址，默认 http://127.0.0.1:3000",
		"  WEBDAV_BASE_URL  WebDAV 根地址，默认 BASE_URL 加 /webdav（生产 Nginx 模式可指向 https://<域名>/webdav）",
		...config.accountEnv.map((name) => `  ${name}`),
	].join("\n");
}

interface ParsedArgs {
	checkOnly: boolean;
	help: boolean;
}

function usageError(
	json: boolean,
	config: SmokeConfig,
	message: string,
): never {
	const text = `${message}\n${usage(config)}`;
	if (json) {
		writeStderr(`${text}\n`);
		writeStdout(`${JSON.stringify({ ok: false, error: message })}\n`);
	} else {
		writeStderr(`${text}\n`);
	}
	process.exit(EXIT_USAGE);
}

function parseArgs(
	json: boolean,
	config: SmokeConfig,
	argv: readonly string[],
): ParsedArgs {
	let checkOnly = false;
	let help = false;
	for (const argument of argv) {
		if (argument === "--check-only") {
			checkOnly = true;
			continue;
		}
		if (argument === "--help" || argument === "-h") {
			help = true;
			continue;
		}
		usageError(
			json,
			config,
			argument.startsWith("-")
				? `未知参数：${argument}`
				: `不接受位置参数：${argument}`,
		);
	}
	return { checkOnly, help };
}

function readEnv(source: NodeJS.ProcessEnv, key: string): string {
	return source[key]?.trim() ?? "";
}

function resolveBaseUrl(
	json: boolean,
	config: SmokeConfig,
	env: NodeJS.ProcessEnv,
): string {
	const configured = readEnv(env, "BASE_URL");
	const baseUrl = (configured || DEFAULT_BASE_URL).replace(/\/+$/, "");
	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch {
		usageError(
			json,
			config,
			`BASE_URL 不是合法 URL：${baseUrl}（例如 http://127.0.0.1:3000）`,
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		usageError(
			json,
			config,
			`BASE_URL 只支持 http/https，当前为 ${parsed.protocol}`,
		);
	}
	return baseUrl;
}

interface HealthCheck {
	ok: boolean;
	detail: string;
	fix?: string;
}

function firstLine(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.split(/\r?\n/)[0]?.trim() || "未知错误";
}

const HEALTH_COMPONENTS = ["database", "redis", "storage", "queue"] as const;

function describeComponents(body: Record<string, unknown>): string {
	return HEALTH_COMPONENTS.map((key) => `${key}=${String(body[key])}`).join(
		" ",
	);
}

/** 请求 `<BASE_URL>/health`：200 且 status=ok 视为通过，其余给出可读原因。 */
async function inspectHealth(baseUrl: string): Promise<HealthCheck> {
	const healthUrl = `${baseUrl}/health`;
	try {
		const response = await fetch(healthUrl, {
			signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
		});
		const text = await response.text();
		let body: Record<string, unknown> = {};
		try {
			const parsed = JSON.parse(text) as unknown;
			if (parsed && typeof parsed === "object") {
				body = parsed as Record<string, unknown>;
			}
		} catch {
			// 非 JSON 响应按状态码判断
		}
		const status = typeof body.status === "string" ? body.status : "";
		if (response.ok && (status === "" || status === "ok")) {
			const components = describeComponents(body);
			return {
				ok: true,
				detail: `HTTP ${response.status}，status=${status || "ok"}${
					components ? `，${components}` : ""
				}`,
			};
		}
		const components = describeComponents(body);
		return {
			ok: false,
			detail: `HTTP ${response.status}${status ? `，status=${status}` : ""}${
				components ? `（${components}）` : ""
			}`,
			fix: "启动或重启测试栈：bun run dev；仍失败时运行 bun run doctor 查看逐项修复建议",
		};
	} catch (error) {
		return {
			ok: false,
			detail: `无法连接 ${healthUrl}：${firstLine(error)}`,
			fix: "启动测试栈：bun run dev（只启动 API：bun run dev:server）；仍失败时运行 bun run doctor 查看修复建议",
		};
	}
}

/** 打印账号环境变量：密码类只说明是否已设置，避免回显。 */
function describeAccountEnv(
	env: NodeJS.ProcessEnv,
	names: readonly string[],
): string[] {
	return names.map((name) => {
		const value = readEnv(env, name);
		if (!value) return `  ${name}：未设置`;
		if (/PASSWORD/i.test(name)) return `  ${name}：已设置（已隐藏）`;
		return `  ${name}：已设置（${value}）`;
	});
}

/** 冒烟命令入口：按配置执行前置条件检查与底层冒烟，并以进程退出码结束。 */
export async function runSmokeCommand(config: SmokeConfig): Promise<never> {
	const { json, args } = parseJsonFlag(process.argv.slice(2));
	const reporter = createReporter({ json });
	const parsed = parseArgs(json, config, args);
	if (parsed.help) {
		writeStdout(`${usage(config)}\n`);
		process.exit(0);
	}

	const startedAt = Date.now();
	const root = resolveRootDir();
	const baseUrl = resolveBaseUrl(json, config, process.env);
	const overridden = readEnv(process.env, "BASE_URL").length > 0;

	reporter.step(`${config.label}前置条件`);
	reporter.info(
		`目标地址：${baseUrl}${
			overridden ? "（BASE_URL 覆盖）" : "（默认地址，可用 BASE_URL 覆盖）"
		}`,
	);

	const health = await inspectHealth(baseUrl);
	const problems: { code: string; message: string; fix: string }[] = [];
	if (health.ok) {
		reporter.ok("API /health", health.detail);
	} else {
		problems.push({
			code: "API_HEALTH_UNREACHABLE",
			message: health.detail,
			fix: health.fix ?? "bun run dev",
		});
		reporter.fail("API /health 未通过", health.detail, health.fix);
	}

	reporter.info(ACCOUNT_ENV_NOTE);
	for (const line of describeAccountEnv(process.env, config.accountEnv)) {
		reporter.info(line);
	}
	reporter.info(
		"管理员口令状态：由底层冒烟运行时校验（不预先登录、不回显密码）。",
	);
	reporter.warn("数据提醒", config.dataWarning);

	if (problems.length > 0) {
		reporter.info("前置条件未通过，未执行冒烟。");
		reporter.finish({
			ok: false,
			phase: "preflight",
			checkOnly: parsed.checkOnly,
			baseUrl,
			problems,
			durationMs: Date.now() - startedAt,
		});
	}

	if (parsed.checkOnly) {
		reporter.info("--check-only：前置条件检查完成，未执行冒烟。");
		reporter.finish({
			ok: true,
			phase: "check",
			checkOnly: true,
			baseUrl,
			durationMs: Date.now() - startedAt,
		});
	}

	reporter.step(`运行${config.label}（${config.script}）`);
	const result = await runCommand(bunExecutable(), [config.script], {
		cwd: root,
		mode: json ? "tee-stderr" : "tee",
		env: { ...process.env, BASE_URL: baseUrl },
	});
	const durationMs = Date.now() - startedAt;
	const ok = result.code === 0;
	if (ok) {
		reporter.ok(`${config.label}通过`, formatDuration(durationMs));
	} else {
		reporter.fail(
			`${config.label}失败`,
			`退出码 ${result.code ?? "未知"}，用时 ${formatDuration(durationMs)}`,
		);
	}
	reporter.finish({
		ok,
		phase: "smoke",
		checkOnly: false,
		baseUrl,
		exitCode: result.code,
		durationMs,
	});
}
