import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
	cleanEnv,
	parseLastJsonLine,
	REPO_ROOT,
	runTool,
	useTempDir,
} from "./harness";

describe("备份与恢复命令", () => {
	const temp = useTempDir("cloudstorage-backup-");
	const secret = `${randomUUID()} @/+${randomUUID()}`;
	const env = () =>
		cleanEnv({
			DATABASE_URL: `postgresql://fixture:${encodeURIComponent(secret)}@localhost:5432/demo`,
		});
	function run(
		script: string,
		args: string[],
		overrides: NodeJS.ProcessEnv = {},
	) {
		const entry = join(temp.path, "wrapper.ts");
		const target = `scripts/db-${script}.ts`;
		const result = runTool(
			existsSync(entry) ? entry : target,
			[
				...(existsSync(entry)
					? [pathToFileURL(join(REPO_ROOT, target)).href]
					: []),
				...args,
				"--json",
			],
			{ cwd: temp.path, env: { ...env(), ...overrides } },
		);
		expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(result.stdout + result.stderr).not.toContain(secret);
		expect(result.stdout + result.stderr).not.toContain(
			encodeURIComponent(secret),
		);
		return {
			...result,
			data: parseLastJsonLine<{
				ok: boolean;
				file: string;
				verified: boolean;
				tocEntries: number;
				sha256: string;
				error: string;
			}>(result.stdout),
		};
	}
	// 仅为临时工作目录中的 Bun 子进程替换 PostgreSQL 命令，禁止测试接触真实数据库。
	async function stub() {
		await temp.file(
			"wrapper.ts",
			`
 import {mock} from "bun:test";
 import cp from "node:child_process";
 const spawn=cp.spawn;
 mock.module("node:child_process",()=>({spawn(cmd,args,options){
 if(!["pg_dump","pg_restore","docker"].includes(cmd))return spawn(cmd,args,options);
 return spawn(process.execPath,["stub.ts",cmd,...args],options);
 }}));
 const [target]=process.argv.splice(2,1);
 await import(target);
 `,
		);
		await temp.file(
			"stub.ts",
			`
 import {writeFileSync,readFileSync} from "node:fs";
 const args=process.argv.slice(2);
 if(args.includes("--version"))process.exit(0);
 if(args.includes("inspect")){console.log("true");process.exit(0)}
 if(!process.env.PGPASSWORD||args.join(" ").includes(process.env.PGPASSWORD))process.exit(3);
 const action=args.includes("pg_dump")?"dump":args.includes("--list")?"list":"restore";
 if(action==="restore"&&(process.env.PGOPTIONS!=="-c lock_timeout=15s"||
 (args.includes("docker")&&!args.join(" ").includes("-e PGOPTIONS"))))process.exit(5);
 if(process.env.HANG===action)await new Promise(resolve=>setTimeout(resolve,30000));
 if(process.env.FAIL===action){
 console.error("X".repeat(12000),process.env.PGPASSWORD,encodeURIComponent(process.env.PGPASSWORD),"fixture-error",action);
 process.exit(6);
 }
 if(args.includes("pg_dump"))process.stdout.write("fixture-"+crypto.randomUUID());
 else if(args.includes("--list")){
 if(!readFileSync(0,"utf8").startsWith("fixture-")||process.env.FAIL_LIST)process.exit(4);
 console.log("; 目录\\n1; 数据\\n2; 索引");
 }else writeFileSync("restored",readFileSync(0));
 `,
		);
	}
	it("用法错误退出 2，缺失或无效数据库配置退出 1", () => {
		for (const args of [
			["--keep", "-1"],
			["--keep", "NaN"],
			["--driver", "bad"],
			["--dir"],
			["--docker-container", "--bad"],
		])
			expect(run("backup", args).status).toBe(2);
		for (const args of [[], ["--file", "x", "--latest"], ["--yes"]])
			expect(run("restore", args).status).toBe(2);
		expect(run("backup", [], { DATABASE_URL: secret }).status).toBe(1);
		expect(run("backup", ["--help"]).status).toBe(0);
	});
	it("原生与容器预演不生成目录，不输出密码", async () => {
		await stub();
		for (const driver of ["auto", "docker", "native"]) {
			const result = run("backup", [
				"--driver",
				driver,
				"--dry-run",
				"--label",
				"../试 /验",
			]);
			expect(result.status, result.stderr).toBe(0);
			expect(result.data.file).toMatch(/demo-\d{8}-\d{6}-.*\.dump$/);
			expect(existsSync(join(temp.path, ".backups"))).toBe(false);
		}
	});
	it("验证清单、恢复确认门、二进制输入和篡改阻断", async () => {
		await stub();
		const result = run("backup", ["--driver", "docker"]);
		expect(result.status, result.stderr).toBe(0);
		const { file, sha256 } = result.data;
		expect(JSON.parse(readFileSync(`${file}.json`, "utf8"))).toMatchObject({
			verified: true,
			tocEntries: 2,
			schemaVersion: 1,
			sha256,
		});
		expect(readFileSync(`${file}.json`, "utf8")).not.toContain(secret);
		expect(run("restore", ["--latest", "--dry-run"]).status).toBe(0);
		const blocked = run("restore", ["--file", file]);
		expect(blocked.status).toBe(2);
		expect(blocked.data.error).toContain("--yes");
		expect(existsSync(join(temp.path, "restored"))).toBe(false);
		expect(run("restore", ["--latest", "--yes"]).status).toBe(0);
		expect(readFileSync(join(temp.path, "restored"))).toEqual(
			readFileSync(file),
		);
		await temp.file(
			`.backups/db/${file.split(/[\\/]/).at(-1)}`,
			"fixture-changed",
		);
		const bad = run("restore", ["--latest", "--yes"]);
		expect(bad.status).toBe(1);
		expect(bad.data.error).toContain("SHA256");
		expect(
			run("restore", ["--latest", "--skip-hash-check", "--dry-run"]).status,
		).toBe(0);
	});
	it("最新归档只认本实例，更新的异库或手工文件需明确选定", async () => {
		await stub();
		const other = run("backup", ["--label", "foreign"], {
			DATABASE_URL: env().DATABASE_URL?.replace("/demo", "/other"),
		}).data.file;
		const latest = ["--latest", "--dry-run"];
		expect(run("restore", latest).data.error).toContain("--file");
		const current = run("backup", ["--label", "local", "--driver", "docker"])
			.data.file;
		const past = new Date(Date.now() - 60_000);
		const future = new Date(Date.now() + 60_000);
		utimesSync(other, past, past);
		expect(run("restore", latest).data).toMatchObject({
			ok: true,
			file: current,
			driver: "native",
			sourceDatabase: "demo",
		});
		utimesSync(other, future, future);
		expect(run("restore", ["--latest", "--yes"]).data.error).toContain(
			"--file",
		);
		expect(existsSync(join(temp.path, "restored"))).toBe(false);
		const brief = runTool("scripts/dsh-ui-brief.ts", ["--json"], {
			cwd: temp.path,
			env: env(),
		});
		expect(parseLastJsonLine(brief.stdout).backupFile).toBe(current);
		const explicit = run("restore", [
			"--file",
			other,
			"--driver",
			"docker",
			"--yes",
		]);
		expect(explicit.data).toMatchObject({
			ok: true,
			database: "demo",
			sourceDatabase: "other",
			sourceHost: "localhost",
			sourcePort: 5432,
			sourceLabel: "foreign",
			createdAt: expect.any(String),
		});
		utimesSync(other, past, past);
		const manual = await temp.file(".backups/db/manual.dump", "fixture-manual");
		utimesSync(manual, future, future);
		expect(run("restore", latest).data.error).toContain("--file");
		expect(run("restore", ["--file", manual, "--dry-run"]).data).toMatchObject({
			ok: true,
			sourceDatabase: null,
		});
	});
	it("各阶段错误保留脱敏尾部，超时终止并清理未完成归档", async () => {
		await stub();
		const file = run("backup", []).data.file;
		for (const action of ["dump", "list", "restore"]) {
			const result =
				action === "dump"
					? run("backup", ["--label", "failed"], { FAIL: action })
					: run("restore", ["--file", file, "--yes"], { FAIL: action });
			expect(result.status).toBe(1);
			expect(result.data.error).toContain(`fixture-error ${action}`);
			expect(result.data.error.length).toBeLessThan(1200);
			expect(result.stderr).toContain("fixture-error");
			const timeout = { HANG: action, CLOUDSTORAGE_DB_TOOL_TIMEOUT_MS: "500" };
			const hung =
				action === "dump"
					? run("backup", ["--label", "timeout"], timeout)
					: run("restore", ["--file", file, "--yes"], timeout);
			expect(hung.status).toBe(1);
			expect(hung.data.error).toMatch(/超时.*API.*Worker.*持锁事务/);
		}
		expect(readdirSync(join(temp.path, ".backups/db"))).toHaveLength(2);
		expect(existsSync(join(temp.path, "restored"))).toBe(false);
	});
	it("保留份数按库生效，跳过校验与校验失败清理", async () => {
		await stub();
		const dir = join(temp.path, ".backups/db");
		for (const label of ["a", "b", "c"])
			expect(
				run("backup", ["--keep", "0", "--label", label, "--skip-verify"]).data
					.verified,
			).toBe(false);
		expect(readdirSync(dir)).toHaveLength(6);
		await temp.file(".backups/db/other.dump", "独立归档");
		expect(run("backup", ["--keep", "2", "--label", "d"]).status).toBe(0);
		expect(readdirSync(dir)).toHaveLength(5);
		expect(existsSync(join(dir, "other.dump"))).toBe(true);
		expect(
			run("backup", ["--label", "invalid"], { FAIL_LIST: "1" }).status,
		).toBe(1);
		expect(readdirSync(dir)).toHaveLength(5);
	});
});
