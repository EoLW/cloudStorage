import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
	bunExecutable,
	cleanEnv,
	parseLastJsonLine,
	REPO_ROOT,
	runTool,
	useTempDir,
} from "./harness";

describe("个人实例验收", () => {
	const temp = useTempDir("cloudstorage-acceptance-");
	const password = `${randomUUID()} +@/${randomUUID()}`;
	const database = "postgresql://fixture@localhost/demo";
	const credentials = {
		ACCEPTANCE_USERNAME: "fixture",
		ACCEPTANCE_PASSWORD: password,
	};
	const script = "scripts/release-acceptance.ts";
	async function check(
		degraded = false,
		args: string[] = ["--check-only"],
		env: NodeJS.ProcessEnv = {},
	) {
		const server = createServer((req, res) => {
			if (req.url === "/") res.end("Web");
			else if (req.url === "/api/health" || req.url === "/direct/health")
				res.end(
					JSON.stringify({
						status: "ok",
						database: true,
						redis: true,
						storage: true,
						queue: !degraded,
					}),
				);
			else {
				res.statusCode = 404;
				res.end();
			}
		});
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		try {
			const address = server.address();
			if (!address || typeof address === "string")
				throw new Error("测试端口分配失败");
			const web = `http://127.0.0.1:${address.port}`;
			const wrapper = join(temp.path, "wrapper.ts");
			const entry = existsSync(wrapper)
				? [wrapper, pathToFileURL(join(REPO_ROOT, script)).href]
				: [join(REPO_ROOT, script)];
			const skip = args.includes("--backup-dir") ? [] : ["--skip-backup"];
			const child = spawn(
				bunExecutable(),
				[...entry, "--json", ...skip, ...args],
				{
					cwd: temp.path,
					env: cleanEnv({
						ACCEPTANCE_WEB_URL: web,
						CLOUDSTORAGE_LOG_DIR: temp.path,
						...env,
						...(env.ACCEPTANCE_API_URL === "/direct"
							? { ACCEPTANCE_API_URL: `${web}/direct` }
							: {}),
					}),
					windowsHide: true,
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (chunk) => {
				stdout += chunk;
			});
			child.stderr.setEncoding("utf8").on("data", (chunk) => {
				stderr += chunk;
			});
			const code = await new Promise<number | null>((done, reject) => {
				child.once("close", done);
				child.once("error", reject);
			});
			expect(stdout.trim().split(/\r?\n/)).toHaveLength(1);
			expect(stdout + stderr).not.toContain(password);
			expect(stdout + stderr).not.toContain(encodeURIComponent(password));
			const result = parseLastJsonLine<{
				ok: boolean;
				reportDir: string;
				runId: string;
				phases: { name: string; status: string; detail: string }[];
				checks: {
					name: string;
					ok: boolean;
					detail: string;
					warning?: boolean;
				}[];
				environment: { web: string; password: string };
			}>(stdout);
			expect(result.environment.web).toBe(env.ACCEPTANCE_WEB_URL ?? web);
			return { result, code, stderr };
		} finally {
			server.close();
		}
	}
	/** 只替换外部工具，实际执行编排脚本及临时工作区的 Bun 子命令。 */
	async function stubCommands() {
		await temp.file(
			"package.json",
			JSON.stringify({
				scripts: {
					verify: "bun fixture.ts verify",
					smoke: "bun fixture.ts smoke",
					"db:backup": "bun fixture.ts backup",
				},
			}),
		);
		await temp.file(
			"wrapper.ts",
			`
		import {mock} from "bun:test";
		import cp from "node:child_process";
		const spawn=cp.spawn;
		mock.module("node:child_process",()=>({spawn(cmd,args,options){
			if(["pg_dump","pg_restore"].includes(cmd)) return spawn(process.execPath,["--version"],options);
			if(/playwright(?:\\.exe)?$/.test(cmd)) return spawn(process.execPath,["fixture.ts","browser"],options);
			return spawn(cmd,args,options);
		}}));
		const [target]=process.argv.splice(2,1);
		await import(target);
		`,
		);
		await temp.file(
			"fixture.ts",
			`
		import {writeFileSync} from "node:fs";
		const name=process.argv[2];
		const env=process.env;
		writeFileSync(name+".json",JSON.stringify({
			ci: env.CI,primary: env.CLOUDSTORAGE_TEST_USE_PRIMARY_DB,
			api: env.BASE_URL,webdav: env.WEBDAV_BASE_URL,runId: env.ACCEPTANCE_RUN_ID,
			args:process.argv.slice(3),
		}));
		if(env.FAIL_STAGE===name) {
			console.error("错误 fixture-"+name, env.ACCEPTANCE_PASSWORD, encodeURIComponent(env.ACCEPTANCE_PASSWORD));
			if(name==="smoke")console.warn("清理失败，请核查本次资源 fixture-id");
			console.error("错误 token="+crypto.randomUUID());
			process.exit(1);
		}
		`,
		);
	}
	it("验证链预检拒绝主库、连接目标覆盖和不可安全派生的库名", async () => {
		const args = ["--check-only", "--skip-browser", "--with-verify"];
		for (const overrides of [
			{
				CLOUDSTORAGE_TEST_USE_PRIMARY_DB: "1",
				TEST_DATABASE_URL: `${database}_test`,
			},
			{
				TEST_DATABASE_URL:
					"postgres://other@LOCALHOST:5432/%64emo?sslmode=require",
			},
			{ TEST_DATABASE_URL: "postgres://127.0.0.1/demo" },
			{ TEST_DATABASE_URL: `${database}_test?database=demo` },
			{ DATABASE_URL: `${database}?dbname=demo` },
			{ DATABASE_URL: database + "库".repeat(20) },
		]) {
			const { code, result } = await check(false, args, {
				DATABASE_URL: database,
				...overrides,
			});
			expect(code).toBe(1);
			expect(result.checks).toContainEqual(
				expect.objectContaining({ name: "验证链隔离库", ok: false }),
			);
		}
		expect(
			(
				await check(false, args, {
					DATABASE_URL: database,
					TEST_DATABASE_URL: `${database}_test`,
				})
			).code,
		).toBe(0);
	});
	it("即使终端覆盖为 0，也拒绝根 .env 中启用的主库开关", async () => {
		await temp.file(".env", "CLOUDSTORAGE_TEST_USE_PRIMARY_DB=1\n");
		const { code, stderr } = await check(
			false,
			["--check-only", "--skip-browser", "--with-verify"],
			{ DATABASE_URL: database, CLOUDSTORAGE_TEST_USE_PRIMARY_DB: "0" },
		);
		expect(code).toBe(1);
		expect(stderr).toContain("CLOUDSTORAGE_TEST_USE_PRIMARY_DB=1");
	});
	it("验证子进程隔离 CI 和主库开关，浏览器与报告共用运行编号", async () => {
		await stubCommands();
		const { code, result } = await check(false, ["--with-verify"], {
			...credentials,
			DATABASE_URL: database,
			CI: "true",
		});
		expect(code).toBe(0);
		expect(
			JSON.parse(readFileSync(join(temp.path, "verify.json"), "utf8")),
		).toEqual({ ci: "false", primary: "0", args: [] });
		expect(
			JSON.parse(readFileSync(join(temp.path, "browser.json"), "utf8")).runId,
		).toBe(result.runId);
	});
	it("同源与独立 API 分别推导 WebDAV，清理失败保留脱敏资源线索", async () => {
		await stubCommands();
		for (const direct of [false, true]) {
			const { code, result, stderr } = await check(
				false,
				["--with-smoke", "--skip-browser"],
				{
					...credentials,
					ACCEPTANCE_API_URL: direct ? "/direct" : "",
					FAIL_STAGE: "smoke",
				},
			);
			const web = result.environment.web;
			expect(code).toBe(1);
			expect(
				JSON.parse(readFileSync(join(temp.path, "smoke.json"), "utf8")),
			).toMatchObject({
				api: web + (direct ? "/direct" : "/api"),
				webdav: `${web}${direct ? "/direct" : ""}/webdav`,
			});
			const detail = result.phases.find((p) => p.name === "功能冒烟")?.detail;
			expect(detail).toContain("fixture-smoke");
			expect(detail).not.toContain("token=");
			for (const text of [
				detail,
				stderr,
				readFileSync(join(result.reportDir, "report.md"), "utf8"),
			]) {
				expect(text).toContain("清理失败，请核查本次资源 fixture-id");
				expect(text).not.toContain(password);
			}
		}
	});
	it("远程 Web 配本机库时阻断备份预检，显式跳过备份才放行", async () => {
		// 模拟健康的远程站点，不依赖外网或真实数据库驱动。
		await temp.file(
			"wrapper.ts",
			`
			globalThis.fetch = async url => ({
				url, ok: true, status: 200,
				json: async () => ({
					status: "ok", database: true, redis: true, storage: true, queue: true,
				}),
			});
			const [target] = process.argv.splice(2, 1);
			await import(target);
			`,
		);
		const args = ["--check-only", "--backup-dir", "my-backups"];
		for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
			const env = {
				...credentials,
				ACCEPTANCE_WEB_URL: "https://drive.example.test",
				DATABASE_URL: `postgresql://fixture@${host}/demo`,
			};
			const blocked = await check(false, args, env);
			expect(blocked.code).toBe(1);
			expect(blocked.result.checks.filter((item) => !item.ok)).toEqual([
				{
					name: "备份驱动",
					ok: false,
					detail: expect.stringMatching(
						/远程.*DATABASE_URL.*本机.*--skip-backup/,
					),
				},
			]);
			const skipped = await check(false, [...args, "--skip-backup"], env);
			expect(skipped.code).toBe(0);
			expect(skipped.result.checks.some((c) => c.name === "备份驱动")).toBe(
				false,
			);
		}
	});
	it("备份预检只读展示实际目录，本机 Redis 策略未知只警告，失败摘要不泄密", async () => {
		await stubCommands();
		const args = [
			"--backup-dir",
			"my-backups",
			"--skip-browser",
			"--driver",
			"native",
		];
		const env = {
			...credentials,
			DATABASE_URL: database,
			REDIS_URL: "redis://127.0.0.1:1",
		};
		const preview = await check(false, [...args, "--check-only"], env);
		expect(preview.code).toBe(0);
		expect(
			preview.result.checks.find((c) => c.name === "备份驱动")?.detail,
		).toContain(join(temp.path, "my-backups"));
		expect(
			preview.result.checks.some((c) => c.warning && c.name.includes("Redis")),
		).toBe(true);
		expect(existsSync(join(temp.path, "my-backups"))).toBe(false);
		const failed = await check(false, args, { ...env, FAIL_STAGE: "backup" });
		expect(failed.code).toBe(1);
		expect(failed.stderr).toContain("fixture-backup");
		expect(
			JSON.parse(
				readFileSync(join(temp.path, "backup.json"), "utf8"),
			).args.slice(-2),
		).toEqual(["--dir", "my-backups"]);
		const verify = await check(false, ["--with-verify", "--skip-browser"], {
			...env,
			CI: "1",
			FAIL_STAGE: "verify",
		});
		expect(verify.code).toBe(1);
		expect(verify.stderr).toContain("fixture-verify");
		expect(verify.result.checks.some((c) => c.name.includes("Redis"))).toBe(
			false,
		);
	});
	it("进程覆盖本地配置，缺少密码时提示设置方式", async () => {
		await temp.file(
			".env.acceptance.local",
			"ACCEPTANCE_USERNAME=fixture\nACCEPTANCE_WEB_URL=http://127.0.0.1:1\n",
		);
		const missing = await check();
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain("ACCEPTANCE_PASSWORD");
		expect(missing.stderr).toContain(".env.acceptance.local");
		const success = await check(false, ["--check-only"], {
			ACCEPTANCE_PASSWORD: password,
		});
		expect(success.code).toBe(0);
		expect(success.result.environment.password).toBe("已设置（已隐藏）");
	});
	it("本地配置优先于根环境，200 但组件降级时阻断并生成失败报告", async () => {
		await temp.file(".env", "ACCEPTANCE_USERNAME=fixture\n");
		await temp.file(".env.acceptance.local", `ACCEPTANCE_PASSWORD=${password}`);
		expect((await check()).code).toBe(0);
		const failed = await check(true, []);
		expect(failed.code).toBe(1);
		expect(failed.stderr).toContain("queue");
		for (const name of [
			"report.json",
			"report.md",
			"dsh-exploratory-brief.md",
		]) {
			const text = readFileSync(join(failed.result.reportDir, name), "utf8");
			expect(text).not.toContain(password);
			if (name === "report.md") expect(text).toContain("暂不建议放行");
		}
	});
	it("跳过浏览器仍为冒烟核验凭据", async () => {
		expect((await check(false, ["--check-only", "--skip-browser"])).code).toBe(
			0,
		);
		expect(
			(await check(false, ["--check-only", "--skip-browser", "--with-smoke"]))
				.code,
		).toBe(1);
	});
	it("任务单包含工具分工、回滚、安全红线和缺陷模板", () => {
		const run = runTool(
			"scripts/dsh-ui-brief.ts",
			["--backup-file", "database.dump", "--out", "brief.md", "--json"],
			{ cwd: temp.path, env: cleanEnv({ ACCEPTANCE_PASSWORD: password }) },
		);
		expect(run.status).toBe(0);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		const report = parseLastJsonLine<{ out: string; runId: string }>(
			run.stdout,
		);
		const brief = readFileSync(report.out, "utf8");
		expect(brief + run.stdout + run.stderr).not.toContain(password);
		for (const value of [
			`__dsh_ui_explore_${report.runId}`,
			"chrome-devtools-mcp",
			"@deepseek-ai/dsh-cua-windows",
			"db:restore",
			"database.dump",
			"禁止改密",
			"SMTP",
			"回收站",
			"P0",
			"P3",
			"截图路径",
			"复现步骤",
			"网络报错",
			"期望",
			"实际",
		])
			expect(brief).toContain(value);
	});
	it("非法参数或含凭据的地址按用法错误退出并脱敏", () => {
		for (const args of [
			["--unknown"],
			["--driver", "unknown"],
			["--target", `https://fixture:${password}@example.test`],
		]) {
			const run = runTool(script, [...args, "--json"], {
				cwd: temp.path,
				env: cleanEnv(),
			});
			expect(run.status).toBe(2);
			expect(run.stdout + run.stderr).not.toContain(password);
			expect(parseLastJsonLine(run.stdout).ok).toBe(false);
		}
	});
});
