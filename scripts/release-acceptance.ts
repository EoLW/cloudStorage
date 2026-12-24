import { resolve } from "node:path";
import { applyTestTempEnv } from "../test-temp";
import {
	brief,
	deliver,
	latestBackup,
	newRunId,
	preflight,
	type Report,
} from "./lib/acceptance";
import { acceptanceEnv } from "./lib/acceptance-env";
import {
	type createBackup,
	driverOptions,
	gitInfo,
	restoreCommand,
	validateDriverOptions,
} from "./lib/db-backup";
import { resolveEnv } from "./lib/env";
import { bunExecutable, runCommand } from "./lib/exec";
import { resolveLogFilePath } from "./lib/logs";
import { stderrSink, writeStderr } from "./lib/stdio";
import { redactDiagnostic, toolOptions } from "./lib/tool-options";
import { runWithLogCapture } from "./log-capture";

const { root, get, has, invalid, reporter } = toolOptions(
	"acceptance",
	["with-verify", "with-smoke", "skip-backup", "skip-browser", "check-only"],
	{
		target: "Web 根地址",
		"backup-dir": "备份目录",
		"report-dir": "报告目录",
		...driverOptions,
	},
);
validateDriverOptions(get, invalid);

/** 只保留可用于定位问题的错误行，单独收集清理失败项以免被后续输出挤掉。 */
function commandFailure(output: string, password: string) {
	const secrets = [password];
	for (const [name, value] of Object.entries(resolveEnv(root))) {
		if (!value) continue;
		if (/PASSWORD|SECRET|TOKEN|API_KEY|ENCRYPTION_KEY|COOKIE/i.test(name))
			secrets.push(value);
		if (name.endsWith("_URL")) {
			const encoded = URL.parse(value)?.password;
			if (encoded) {
				secrets.push(encoded);
				try {
					secrets.push(decodeURIComponent(encoded));
				} catch {
					/* 无效编码只匹配原文 */
				}
			}
		}
	}
	const cleanup = new Set<string>();
	const details = new Set<string>();
	for (const line of output.split(/\r?\n/)) {
		if (!/清理失败|失败|错误|异常|超时|不可达|拒绝|error|fail|✗/i.test(line))
			continue;
		const safe = redactDiagnostic(line, secrets).trim().slice(0, 360);
		if (safe.includes("清理失败，请核查本次资源")) cleanup.add(safe);
		else details.add(safe);
	}
	return [...cleanup, ...Array.from(details).slice(-4)]
		.join("。")
		.slice(0, 3000);
}

/** 依序完成只读预检、可选验证、备份、冒烟和浏览器验收，失败后仍生成报告。 */
async function main() {
	const config = acceptanceEnv(root, get("target"));
	const started = Date.now();
	const checks = await preflight(root, config, get, has);
	for (const item of checks) {
		if (item.warning) reporter.warn(item.name, item.detail);
		else if (item.ok) reporter.ok(item.name, item.detail);
		else reporter.fail(item.name, item.detail);
	}
	const ok = checks.every((item) => item.ok);
	const durationMs = Date.now() - started;
	if (has("check-only"))
		reporter.finish({
			ok,
			checkOnly: true,
			environment: config.summary,
			checks,
			durationMs,
		});
	const runId = newRunId();
	const report: Report = {
		ok,
		runId,
		environment: config.summary,
		checks,
		revision: await gitInfo(root),
		phases: [
			{
				name: "预检",
				status: ok ? "通过" : "失败",
				durationMs,
				detail: ok ? "" : "请核对预检结果",
			},
		],
		recommendRelease: false,
		reportDir: resolve(
			root,
			get("report-dir") ?? `test-results/acceptance/${runId}`,
		),
		log: resolveLogFilePath("acceptance.log"),
		html: resolve(root, "playwright-report/acceptance/index.html"),
		trace: resolve(root, "test-results/acceptance-playwright/**/trace.zip"),
	};
	const childEnv = { ...process.env };
	applyTestTempEnv(childEnv);
	/** 为每个阶段记录耗时与失败原因，前置失败时后续阶段保留为未执行。 */
	async function phase(
		name: string,
		enabled: boolean,
		run: () => Promise<void>,
	) {
		const start = Date.now();
		const result: Report["phases"][number] = {
			name,
			status: enabled ? "未执行" : "跳过",
			detail: "",
			durationMs: 0,
		};
		report.phases.push(result);
		if (!enabled || !report.ok) return;
		reporter.step(name);
		try {
			await run();
			result.status = "通过";
			reporter.ok(name);
		} catch (error) {
			report.ok = false;
			result.status = "失败";
			result.detail = error instanceof Error ? error.message : "执行失败";
			writeStderr(`✗ ${name}，${result.detail}\n`);
		} finally {
			result.durationMs = Date.now() - start;
		}
	}
	/** 捕获子命令输出，成功时交给调用方解析，失败时仅报告脱敏摘要。 */
	async function command(
		name: "verify" | "db:backup" | "smoke",
		args: string[] = [],
		env: NodeJS.ProcessEnv = childEnv,
	) {
		const result = await runCommand(bunExecutable(), ["run", name, ...args], {
			cwd: root,
			mode: "capture",
			env,
		});
		if (result.code !== 0) {
			const detail = commandFailure(
				`${result.stdout}\n${result.stderr}`,
				config.password,
			);
			throw new Error(
				[`${name} 退出码 ${result.code}`, detail].filter(Boolean).join("。"),
			);
		}
		return result.stdout;
	}
	await phase("验证链", has("with-verify"), async () => {
		// 显式覆盖两个开关，防止子进程重新加载 .env 时回落到主库。
		await command("verify", [], {
			...childEnv,
			CI: "false",
			CLOUDSTORAGE_TEST_USE_PRIMARY_DB: "0",
		});
	});
	await phase("数据库备份", !has("skip-backup"), async () => {
		const args = ["--", "--label", "pre-acceptance", "--json"];
		for (const key of ["driver", "docker-container", "backup-dir"]) {
			const value = get(key);
			if (value) args.push(key === "backup-dir" ? "--dir" : `--${key}`, value);
		}
		const output = await command("db:backup", args);
		let result: Awaited<ReturnType<typeof createBackup>> & { ok: boolean };
		try {
			result = JSON.parse(output);
		} catch {
			throw new Error("备份命令未返回有效的 JSON 摘要");
		}
		if (
			!result?.ok ||
			!result.verified ||
			!result.file ||
			!/^[0-9a-f]{64}$/.test(result.sha256)
		)
			throw new Error("未获得已校验的归档");
		report.backup = {
			file: result.file,
			sha256: result.sha256,
			command: restoreCommand(
				result.file,
				result.driver,
				result.dockerContainer,
			),
		};
		reporter.info(`备份 ${report.backup.file}`);
	});
	await phase("功能冒烟", has("with-smoke"), async () => {
		await command("smoke", [], {
			...childEnv,
			BASE_URL: config.api,
			WEBDAV_BASE_URL:
				config.api === `${config.web}/api`
					? `${config.web}/webdav`
					: `${config.api}/webdav`,
			SMOKE_USERNAME: config.username,
			SMOKE_PASSWORD: config.password,
		});
	});
	await phase("浏览器验收", !has("skip-browser"), async () => {
		const command = resolve(
			root,
			"node_modules/.bin",
			process.platform === "win32" ? "playwright.exe" : "playwright",
		);
		const result = await runWithLogCapture({
			command,
			args: ["test", "--config", "playwright.acceptance.config.ts"],
			cwd: root,
			env: {
				...childEnv,
				ACCEPTANCE_WEB_URL: config.web,
				ACCEPTANCE_RUN_ID: runId,
				ACCEPTANCE_USERNAME: config.username,
				ACCEPTANCE_PASSWORD: config.password,
			},
			name: "acceptance",
			log: report.log,
			stdout: stderrSink,
			stderr: stderrSink,
		});
		if (result.code !== 0) throw new Error(`请检查浏览器日志 ${report.log}`);
	});
	report.recommendRelease =
		report.ok && !!report.backup && !has("skip-browser");
	const file =
		report.backup?.file ??
		(await latestBackup(root, get("backup-dir")).catch(() => undefined));
	await deliver(
		report,
		brief(runId, config.web, report.revision, file, report.backup?.command),
	);
	reporter.info(`报告目录 ${report.reportDir}`);
	reporter.finish({ ...report });
}
try {
	await main();
} catch (error) {
	if (
		get("target") &&
		error instanceof Error &&
		error.message.startsWith("请使用")
	)
		invalid(error.message);
	reporter.fail("验收初始化或报告写入失败，请检查环境与目录权限");
	reporter.finish({ ok: false, error: "验收初始化或报告写入失败" });
}
