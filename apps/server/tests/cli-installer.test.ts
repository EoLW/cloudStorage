import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
	chmod,
	copyFile,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
	createDb,
	evaluatePostgresExtensions,
	probePostgres,
} from "@cloudstorage/db";
import { Redis } from "ioredis";
import { afterEach, describe, expect, it } from "vitest";

import { withRedisProbe } from "../../../tests/tools/redis-fixture";
import {
	buildPostgresUrl,
	buildRedisUrl,
	defaultCheckRedis,
	FOUNDER_DEFAULTS,
	type InstallerDeps,
	type InstallLockMeta,
	type PromptQuestion,
	parsePostgresUrl,
	parseRedisUrl,
	renderRootEnvTemplate,
	runAdminPassword,
	runDoctor,
	runInstall,
	runMigrate,
} from "../src/installer";
import { resolveStorageRoot } from "../src/storage-root";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI_ENTRY = resolve(REPO_ROOT, "apps/server/src/cli.ts");
const ROOT_SCHEMA_PATH = resolve(REPO_ROOT, ".env.schema");
const healthyPolicy = {
	status: "ok",
	detail: "maxmemory-policy noeviction",
} as const;

async function getUnusedLocalPort(): Promise<number> {
	return await new Promise((resolvePort, reject) => {
		const server = createServer();
		server.unref();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close();
				reject(new Error("无法分配临时端口"));
				return;
			}
			const { port } = address;
			server.close((closeErr) => {
				if (closeErr) reject(closeErr);
				else resolvePort(port);
			});
		});
	});
}

describe("cli installer & install.lock gate", () => {
	const tempDirs: string[] = [];

	async function makeTempRoot(
		prefix = "cloudstorage-cli-installer-",
	): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	function createIsolatedDeps(
		repoRoot: string,
		overrides: Partial<InstallerDeps> = {},
	): {
		deps: Partial<InstallerDeps>;
		logs: string[];
		errors: string[];
		outputs: string[];
		commands: { command: string; args: string[]; cwd: string }[];
		promptsAsked: PromptQuestion[][];
		events: string[];
	} {
		const logs: string[] = [];
		const errors: string[] = [];
		const outputs: string[] = [];
		const commands: { command: string; args: string[]; cwd: string }[] = [];
		const promptsAsked: PromptQuestion[][] = [];
		const events: string[] = [];

		const deps: Partial<InstallerDeps> = {
			repoRoot,
			env: {},
			isTTY: false,
			versions: { node: "22.14.0", bun: "1.4.5" },
			appVersion: "0.1.0-test",
			now: () => new Date("2026-12-07T12:00:00.000Z"),
			prompter: async (questions) => {
				promptsAsked.push(questions);
				events.push(
					`prompt:${questions.map((question) => question.name).join(",")}`,
				);
				return {};
			},
			probes: {
				checkPostgres: async () => {
					events.push("probe:postgres");
				},
				checkRedis: async () => {
					events.push("probe:redis");
					return healthyPolicy;
				},
			},
			runCommand: async (command, args, cwd) => {
				commands.push({ command, args, cwd });
				events.push(`cmd:${command} ${args.join(" ")}`);
			},
			db: {
				applyMigrations: async () => {
					events.push("db:migrate");
				},
				seedInstance: async (_url, founder) => {
					events.push("db:seed");
					return {
						founderCreated: true,
						founderUsername: founder.username,
						founderEmail: founder.email,
						connectionCreated: true,
					};
				},
				inspectDoctor: async () => {
					events.push("db:doctor");
					return {
						founderCount: 1,
						connectionCount: 1,
						hasDefaultConnection: true,
						tableCount: 21,
					};
				},
				resetAdminPassword: async (_url, usernameInput, resolvePassword) => {
					events.push("db:resetAdminPassword");
					await resolvePassword(usernameInput);
					return { username: usernameInput.trim().toLowerCase() };
				},
			},
			io: {
				log: (message) => logs.push(message),
				error: (message) => errors.push(message),
				out: (message) => outputs.push(message),
			},
			...overrides,
		};

		return { deps, logs, errors, outputs, commands, promptsAsked, events };
	}

	afterEach(async () => {
		await Promise.all(
			tempDirs.splice(0).map(async (dir) => {
				await chmod(join(dir, "install.lock"), 0o644).catch(() => undefined);
				await rm(dir, { recursive: true, force: true });
			}),
		);
	});

	describe("install.lock gate & CLI strict flags", () => {
		it("blocks reinstall immediately when install.lock exists without running probes, commands, or writes", async () => {
			const tempRoot = await makeTempRoot();
			await writeFile(join(tempRoot, "install.lock"), "{}\n", "utf8");
			await chmod(join(tempRoot, "install.lock"), 0o444);

			const { deps, commands, promptsAsked, events } =
				createIsolatedDeps(tempRoot);

			let caughtError: Error | null = null;
			try {
				await runInstall({ yes: true }, deps);
			} catch (error) {
				caughtError = error as Error;
			}

			expect(caughtError).not.toBeNull();
			expect(caughtError?.message).toContain("install.lock");
			expect(caughtError?.message).toContain("migrate");
			expect(caughtError?.message).toContain("chmod +w install.lock");
			expect(caughtError?.message).toContain("attrib -R install.lock");
			expect(commands).toEqual([]);
			expect(promptsAsked).toEqual([]);
			expect(events).toEqual([]);
			expect(existsSync(join(tempRoot, ".env"))).toBe(false);
		});

		it("exposes --yes and --skip-install in install --help and rejects --force via strict yargs", () => {
			const helpResult = spawnSync(
				"bun",
				["run", CLI_ENTRY, "install", "--help"],
				{
					cwd: REPO_ROOT,
					encoding: "utf8",
				},
			);
			expect(helpResult.status).toBe(0);
			expect(helpResult.stdout).toContain("--yes");
			expect(helpResult.stdout).toContain("--skip-install");
			expect(helpResult.stdout).not.toContain("--force");

			const forceResult = spawnSync(
				"bun",
				["run", CLI_ENTRY, "install", "--force"],
				{
					cwd: REPO_ROOT,
					encoding: "utf8",
				},
			);
			expect(forceResult.status).not.toBe(0);
		});
	});

	describe("execution order & failure atomicity", () => {
		it("executes install steps in exact order and ensures .env exists before env:generate", async () => {
			const tempRoot = await makeTempRoot();
			let envPresentDuringCodegen = false;
			let storagePresentDuringMigrate = false;

			const { deps, events } = createIsolatedDeps(tempRoot, {
				runCommand: async (command, args) => {
					events.push(`cmd:${command} ${args.join(" ")}`);
					if (args.join(" ") === "run env:generate") {
						envPresentDuringCodegen = existsSync(join(tempRoot, ".env"));
					}
				},
				db: {
					applyMigrations: async () => {
						events.push("db:migrate");
						storagePresentDuringMigrate = existsSync(join(tempRoot, "storage"));
					},
					seedInstance: async (_url, founder) => {
						events.push("db:seed");
						return {
							founderCreated: true,
							founderUsername: founder.username,
							founderEmail: founder.email,
							connectionCreated: true,
						};
					},
					inspectDoctor: async () => ({
						founderCount: 1,
						connectionCount: 1,
						hasDefaultConnection: true,
						tableCount: 21,
					}),
					resetAdminPassword: async () => ({ username: "endmyworld" }),
				},
			});

			await runInstall({ yes: true }, deps);

			expect(envPresentDuringCodegen).toBe(true);
			expect(storagePresentDuringMigrate).toBe(true);
			expect(events).toEqual([
				"cmd:bun install",
				"probe:postgres",
				"probe:redis",
				"cmd:bun run env:generate",
				"db:migrate",
				"db:seed",
			]);
			expect(existsSync(join(tempRoot, "install.lock"))).toBe(true);
		});

		it("never writes .env or install.lock when bun install, PG probe, or Redis probe fails", async () => {
			const rootInstallFail = await makeTempRoot();
			await expect(
				runInstall(
					{ yes: true },
					createIsolatedDeps(rootInstallFail, {
						runCommand: async () => {
							throw new Error("bun install failed");
						},
					}).deps,
				),
			).rejects.toThrow("bun install failed");
			expect(existsSync(join(rootInstallFail, ".env"))).toBe(false);
			expect(existsSync(join(rootInstallFail, "install.lock"))).toBe(false);

			const rootPgFail = await makeTempRoot();
			await expect(
				runInstall(
					{ yes: true },
					createIsolatedDeps(rootPgFail, {
						probes: {
							checkPostgres: async () => {
								throw new Error("pg refused");
							},
							checkRedis: async () => healthyPolicy,
						},
					}).deps,
				),
			).rejects.toThrow("pg refused");
			expect(existsSync(join(rootPgFail, ".env"))).toBe(false);
			expect(existsSync(join(rootPgFail, "install.lock"))).toBe(false);

			const rootRedisFail = await makeTempRoot();
			await expect(
				runInstall(
					{ yes: true },
					createIsolatedDeps(rootRedisFail, {
						probes: {
							checkPostgres: async () => undefined,
							checkRedis: async () => {
								throw new Error("redis refused");
							},
						},
					}).deps,
				),
			).rejects.toThrow("redis refused");
			expect(existsSync(join(rootRedisFail, ".env"))).toBe(false);
			expect(existsSync(join(rootRedisFail, "install.lock"))).toBe(false);
		});

		it("never creates install.lock when env:generate, migrate, or seed fails", async () => {
			const rootCodegenFail = await makeTempRoot();
			await expect(
				runInstall(
					{ yes: true, skipInstall: true },
					createIsolatedDeps(rootCodegenFail, {
						runCommand: async () => {
							throw new Error("codegen failed");
						},
					}).deps,
				),
			).rejects.toThrow("codegen failed");
			expect(existsSync(join(rootCodegenFail, ".env"))).toBe(true);
			expect(existsSync(join(rootCodegenFail, "install.lock"))).toBe(false);

			const rootMigrateFail = await makeTempRoot();
			await expect(
				runInstall(
					{ yes: true, skipInstall: true },
					createIsolatedDeps(rootMigrateFail, {
						db: {
							applyMigrations: async () => {
								throw new Error("migration failed");
							},
							seedInstance: async () => ({
								founderCreated: true,
								founderUsername: "endmyworld",
								founderEmail: "cyx.emw@qq.com",
								connectionCreated: true,
							}),
							inspectDoctor: async () => ({
								founderCount: 1,
								connectionCount: 1,
								hasDefaultConnection: true,
								tableCount: 21,
							}),
							resetAdminPassword: async () => ({ username: "endmyworld" }),
						},
					}).deps,
				),
			).rejects.toThrow("migration failed");
			expect(existsSync(join(rootMigrateFail, "install.lock"))).toBe(false);

			const rootSeedFail = await makeTempRoot();
			await expect(
				runInstall(
					{ yes: true, skipInstall: true },
					createIsolatedDeps(rootSeedFail, {
						db: {
							applyMigrations: async () => undefined,
							seedInstance: async () => {
								throw new Error("seed failed");
							},
							inspectDoctor: async () => ({
								founderCount: 1,
								connectionCount: 1,
								hasDefaultConnection: true,
								tableCount: 21,
							}),
							resetAdminPassword: async () => ({ username: "endmyworld" }),
						},
					}).deps,
				),
			).rejects.toThrow("seed failed");
			expect(existsSync(join(rootSeedFail, "install.lock"))).toBe(false);
		});
	});

	describe("URL encoding, special characters, IPv6, and live probe helpers", () => {
		it("URL-encodes PG and Redis credentials with special characters and IPv6 hosts", async () => {
			const pgInput = {
				host: "::1",
				port: 5432,
				database: "my_db?x",
				user: "usr:name@corp",
				password: "p@ss:w#rd%20/?& x!",
			};
			const pgUrl = buildPostgresUrl(pgInput);
			expect(pgUrl).toBe(
				"postgresql://usr%3Aname%40corp:p%40ss%3Aw%23rd%2520%2F%3F%26%20x!@[::1]:5432/my_db%3Fx",
			);
			expect(parsePostgresUrl(pgUrl)).toEqual(pgInput);

			// 验证标准 URL 解析与底层 pg Pool / probePostgres 能正确处理含特殊字符与 IPv6 的连接串
			const parsedUrl = new URL(pgUrl);
			expect(parsedUrl.hostname).toBe("[::1]");
			expect(parsedUrl.port).toBe("5432");
			expect(decodeURIComponent(parsedUrl.username)).toBe("usr:name@corp");
			expect(decodeURIComponent(parsedUrl.password)).toBe("p@ss:w#rd%20/?& x!");
			expect(decodeURIComponent(parsedUrl.pathname.slice(1))).toBe("my_db?x");

			const closedPgPort = await getUnusedLocalPort();
			const probeUrl = buildPostgresUrl({
				...pgInput,
				host: "127.0.0.1",
				port: closedPgPort,
			});
			const db = createDb({ DATABASE_URL: probeUrl });
			await (db.$client as { end?: () => Promise<void> })
				.end?.()
				.catch(() => undefined);
			await expect(probePostgres(probeUrl, 1500)).rejects.toThrow();

			const redisNoPass = buildRedisUrl({
				host: "127.0.0.1",
				port: 6379,
				password: "",
			});
			expect(redisNoPass).toBe("redis://127.0.0.1:6379");
			expect(parseRedisUrl(redisNoPass)).toEqual({
				host: "127.0.0.1",
				port: 6379,
				password: "",
			});

			const redisWithPass = buildRedisUrl({
				host: "::1",
				port: 6380,
				password: "p@ss:w#rd%20/?& x!",
			});
			expect(redisWithPass).toBe(
				"redis://:p%40ss%3Aw%23rd%2520%2F%3F%26%20x!@[::1]:6380",
			);
			expect(parseRedisUrl(redisWithPass)).toEqual({
				host: "::1",
				port: 6380,
				password: "p@ss:w#rd%20/?& x!",
			});

			const redisClient = new Redis(redisWithPass, { lazyConnect: true });
			redisClient.on("error", () => undefined);
			try {
				expect(redisClient.options.host).toBe("::1");
				expect(redisClient.options.port).toBe(6380);
				expect(redisClient.options.password).toBe("p@ss:w#rd%20/?& x!");
			} finally {
				redisClient.disconnect();
			}
		});

		it.each([
			["noeviction", "maxmemory-policy noeviction"],
			["allkeys-lru", "警告：maxmemory-policy 为 allkeys-lru"],
			[null, "警告：策略未知（权限受限，请人工确认设为 noeviction）"],
		])(
			"安装与自检只读检查 Redis 策略 %s，警告不阻断流程",
			async (policy, detail) => {
				const commands = await withRedisProbe(policy, async (url) => {
					const { deps, logs, outputs } = createIsolatedDeps(
						await makeTempRoot(),
						{
							env: { REDIS_URL: url },
							probes: {
								checkPostgres: async () => undefined,
								checkRedis: defaultCheckRedis,
							},
						},
					);
					await runInstall({ yes: true, skipInstall: true }, deps);
					const report = await runDoctor(deps);
					expect(report.ok).toBe(true);
					for (const lines of [logs, outputs]) {
						const line = lines.find((value) => value.includes("Redis"));
						expect(line).toContain(detail);
						if (policy === "allkeys-lru") {
							expect(line).toMatch(/BullMQ.*执行锁.*WebDAV.*淘汰/);
							expect(line).toContain("CONFIG SET maxmemory-policy noeviction");
							expect(line).toMatch(/redis\.conf.*Docker Compose/);
						} else expect(line).not.toContain("CONFIG SET");
					}
				});
				expect(commands).toEqual([
					"PING",
					"INFO MEMORY",
					"PING",
					"INFO MEMORY",
				]);
			},
		);

		it("defaultCheckRedis fails cleanly on an unreachable port without hanging", async () => {
			const closedPort = await getUnusedLocalPort();
			await expect(
				defaultCheckRedis(`redis://:secretPass@127.0.0.1:${closedPort}`),
			).rejects.toThrow("无法连接 Redis");
		});
	});

	describe("interactive retries, password masking, and non-interactive modes", () => {
		it("retries PG and Redis prompts in-place on probe failures without echoing passwords and writes .env only after both pass", async () => {
			const tempRoot = await makeTempRoot();
			const pgSecret = "pg@Pass#123";
			const redisSecret = "rd@Pass#456";
			let pgAttempts = 0;
			let redisAttempts = 0;
			let envExistedDuringFirstFailure = false;

			const promptAnswers: Record<string, string>[] = [
				// 第 1 次 PG（失败）
				{
					host: "127.0.0.1",
					port: "5432",
					database: "cloudstorage",
					user: "postgres",
					password: pgSecret,
				},
				// 第 2 次 PG（成功）
				{
					host: "127.0.0.1",
					port: "5432",
					database: "cloudstorage",
					user: "postgres",
					password: pgSecret,
				},
				// 第 1 次 Redis（失败）
				{
					host: "127.0.0.1",
					port: "6379",
					password: redisSecret,
				},
				// 第 2 次 Redis（成功）
				{
					host: "127.0.0.1",
					port: "6379",
					password: "",
				},
				// 创始人管理员
				{
					username: "founder_one",
					email: "founder@example.com",
					password: "StrongPassword123!",
					name: "创始人",
				},
			];

			let probedPgUrl = "";
			let probedRedisUrl = "";

			const { deps, errors, promptsAsked } = createIsolatedDeps(tempRoot, {
				isTTY: true,
				env: { CI: "false" },
				prompter: async (questions) => {
					promptsAsked.push(questions);
					const next = promptAnswers.shift();
					if (!next) throw new Error("unexpected prompt");
					return next;
				},
				probes: {
					checkPostgres: async (url) => {
						pgAttempts += 1;
						probedPgUrl = url;
						if (pgAttempts === 1) {
							envExistedDuringFirstFailure = existsSync(join(tempRoot, ".env"));
							throw new Error(`auth failed for ${url}`);
						}
					},
					checkRedis: async (url) => {
						redisAttempts += 1;
						probedRedisUrl = url;
						if (redisAttempts === 1) {
							throw new Error(`WRONGPASS for ${url}`);
						}
						return healthyPolicy;
					},
				},
			});

			await runInstall({ skipInstall: true }, deps);

			expect(envExistedDuringFirstFailure).toBe(false);
			expect(pgAttempts).toBe(2);
			expect(redisAttempts).toBe(2);
			expect(probedPgUrl).toBe(
				"postgresql://postgres:pg%40Pass%23123@127.0.0.1:5432/cloudstorage",
			);
			expect(probedRedisUrl).toBe("redis://127.0.0.1:6379");

			// 验证密码字段使用 type: "password" 掩码且未在错误输出中泄露明文密码
			const pgPasswordPrompt = promptsAsked[0]?.find(
				(q) => q.name === "password",
			);
			const redisPasswordPrompt = promptsAsked[2]?.find(
				(q) => q.name === "password",
			);
			const founderPasswordPrompt = promptsAsked[4]?.find(
				(q) => q.name === "password",
			);
			expect(pgPasswordPrompt?.type).toBe("password");
			expect(redisPasswordPrompt?.type).toBe("password");
			expect(redisPasswordPrompt?.initial).toBe("");
			expect(founderPasswordPrompt?.type).toBe("password");
			expect(errors.join("\n")).not.toContain(pgSecret);
			expect(errors.join("\n")).not.toContain(encodeURIComponent(pgSecret));
			expect(errors.join("\n")).not.toContain(redisSecret);
			expect(errors.join("\n")).not.toContain(encodeURIComponent(redisSecret));
			expect(existsSync(join(tempRoot, "install.lock"))).toBe(true);
		});

		it("aborts cleanly when interactive prompter is cancelled without writing .env or install.lock", async () => {
			const tempRoot = await makeTempRoot();
			const { deps } = createIsolatedDeps(tempRoot, {
				isTTY: true,
				env: { CI: "0" },
				prompter: async () => {
					throw new Error("已取消交互输入");
				},
			});

			await expect(runInstall({ skipInstall: true }, deps)).rejects.toThrow(
				"已取消交互输入",
			);
			expect(existsSync(join(tempRoot, ".env"))).toBe(false);
			expect(existsSync(join(tempRoot, "install.lock"))).toBe(false);
		});

		it("skips prompts in --yes, !isTTY, and CI=true modes, reusing existing env URLs verbatim", async () => {
			const tempRoot = await makeTempRoot();
			const customPg =
				"postgresql://prod_user:secret@db.internal:5433/app_db?sslmode=require";
			const customRedis = "rediss://:redisSecret@cache.internal:6380/2";
			let receivedPg = "";
			let receivedRedis = "";

			const { deps, promptsAsked } = createIsolatedDeps(tempRoot, {
				isTTY: true,
				env: {
					DATABASE_URL: customPg,
					REDIS_URL: customRedis,
				},
				probes: {
					checkPostgres: async (url) => {
						receivedPg = url;
					},
					checkRedis: async (url) => {
						receivedRedis = url;
						return healthyPolicy;
					},
				},
			});

			await runInstall({ yes: true, skipInstall: true }, deps);

			expect(promptsAsked).toEqual([]);
			expect(receivedPg).toBe(customPg);
			expect(receivedRedis).toBe(customRedis);

			// CI=true 且无预置 URL 时回退到本地默认值
			const ciRoot = await makeTempRoot();
			let ciPg = "";
			let ciRedis = "";
			const ciDeps = createIsolatedDeps(ciRoot, {
				isTTY: true,
				env: { CI: "true" },
				probes: {
					checkPostgres: async (url) => {
						ciPg = url;
					},
					checkRedis: async (url) => {
						ciRedis = url;
						return healthyPolicy;
					},
				},
			});
			await runInstall({ skipInstall: true }, ciDeps.deps);
			expect(ciDeps.promptsAsked).toEqual([]);
			expect(ciPg).toBe(
				"postgresql://postgres:postgres@127.0.0.1:5432/cloudstorage",
			);
			expect(ciRedis).toBe("redis://127.0.0.1:6379");
		});
	});

	describe("commented root .env template, secret preservation & varlock validation", () => {
		it("generates commented root .env with only 4 required keys active and passes varlock load", async () => {
			const tempRoot = await makeTempRoot();
			await copyFile(ROOT_SCHEMA_PATH, join(tempRoot, ".env.schema"));

			const { deps } = createIsolatedDeps(tempRoot);
			await runInstall({ yes: true, skipInstall: true }, deps);

			const rawEnv = await readFile(join(tempRoot, ".env"), "utf8");
			const uncommentedKeys = rawEnv
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 0 && !line.startsWith("#"))
				.map((line) => line.split("=")[0]);

			expect(uncommentedKeys).toEqual([
				"DATABASE_URL",
				"REDIS_URL",
				"BETTER_AUTH_SECRET",
				"STORAGE_ENCRYPTION_KEY",
			]);

			for (const optionalComment of [
				"# NODE_ENV=development",
				'# STORAGE_ROOT=""',
				'# CORS_ORIGIN="*"',
				"# COOKIE_SECURE=auto",
				'# API_URL=""',
				`# API_INTERNAL_URL="http://127.0.0.1:${"$"}{PORT:-3000}"`,
				"# PORT=3000",
				"# WEB_PORT=3001",
			]) {
				expect(rawEnv).toContain(optionalComment);
			}

			// 验证生成的密钥为 64 位 base64url（>= 32）
			const kv = Object.fromEntries(
				rawEnv
					.split(/\r?\n/)
					.map((line) => line.trim())
					.filter((line) => line && !line.startsWith("#"))
					.map((line) => {
						const idx = line.indexOf("=");
						return [line.slice(0, idx), line.slice(idx + 1)];
					}),
			);
			expect(kv.BETTER_AUTH_SECRET).toMatch(/^[A-Za-z0-9_-]{64}$/);
			expect(kv.STORAGE_ENCRYPTION_KEY).toMatch(/^[A-Za-z0-9_-]{64}$/);

			// 使用隔离环境变量运行 varlock load 验证生成的 .env 符合根 .env.schema
			const cleanEnv: Record<string, string | undefined> = {
				PATH: process.env.PATH,
				SystemRoot: process.env.SystemRoot,
				COMSPEC: process.env.COMSPEC,
				HOME: process.env.HOME,
				USERPROFILE: process.env.USERPROFILE,
			};
			const varlockResult = spawnSync(
				"bun",
				["x", "varlock", "load", "--path", tempRoot, "--format", "json"],
				{
					cwd: REPO_ROOT,
					env: cleanEnv as NodeJS.ProcessEnv,
					encoding: "utf8",
				},
			);
			expect(varlockResult.status).toBe(0);
			const parsedVarlock = JSON.parse(varlockResult.stdout) as Record<
				string,
				unknown
			>;
			expect(parsedVarlock.PORT).toBe(3000);
			expect(parsedVarlock.WEB_PORT).toBe(3001);
			expect(parsedVarlock.CORS_ORIGIN).toBe("*");
			expect(parsedVarlock.COOKIE_SECURE).toBe("auto");
		});

		it("preserves existing >= 32-char secrets and replaces < 32-char secrets", async () => {
			const tempRoot = await makeTempRoot();
			const validSecret = "valid-existing-secret-that-is-over-32-chars";
			await writeFile(
				join(tempRoot, ".env"),
				[
					`BETTER_AUTH_SECRET=${validSecret}`,
					"STORAGE_ENCRYPTION_KEY=too-short",
				].join("\n"),
				"utf8",
			);

			const { deps } = createIsolatedDeps(tempRoot);
			await runInstall({ yes: true, skipInstall: true }, deps);

			const rawEnv = await readFile(join(tempRoot, ".env"), "utf8");
			expect(rawEnv).toContain(`BETTER_AUTH_SECRET=${validSecret}`);
			expect(rawEnv).not.toContain("STORAGE_ENCRYPTION_KEY=too-short");
			const encLine = rawEnv
				.split(/\r?\n/)
				.find((line) => line.startsWith("STORAGE_ENCRYPTION_KEY="));
			expect(encLine?.split("=")[1]?.length).toBeGreaterThanOrEqual(32);
		});
	});

	describe("install.lock metadata, 0444 permissions, --skip-install & STORAGE_ROOT", () => {
		it("writes install.lock with metadata and 0444 read-only permissions, respects --skip-install and custom STORAGE_ROOT", async () => {
			const tempRoot = await makeTempRoot();
			const customStorageDir = join(tempRoot, "custom-mount/storage");

			const { deps, commands } = createIsolatedDeps(tempRoot, {
				env: { STORAGE_ROOT: customStorageDir },
				versions: { node: "22.14.0", bun: "1.4.5" },
				appVersion: "1.2.3",
			});

			await runInstall({ yes: true, skipInstall: true }, deps);

			// --skip-install 跳过 bun install，仍执行 env:generate
			expect(commands.map((c) => c.args.join(" "))).toEqual([
				"run env:generate",
			]);

			// 自定义 STORAGE_ROOT 目录被创建，但 .env 仍保持注释状态
			expect(existsSync(customStorageDir)).toBe(true);
			const rawEnv = await readFile(join(tempRoot, ".env"), "utf8");
			expect(rawEnv).toContain('# STORAGE_ROOT=""');

			// install.lock 元信息与 0444 只读权限
			const lockPath = join(tempRoot, "install.lock");
			const lockMeta = JSON.parse(
				await readFile(lockPath, "utf8"),
			) as InstallLockMeta;
			expect(lockMeta).toEqual({
				installedAt: "2026-12-07T12:00:00.000Z",
				version: "1.2.3",
				nodeVersion: "22.14.0",
				bunVersion: "1.4.5",
			});
			const lockStat = await stat(lockPath);
			expect(lockStat.mode & 0o222).toBe(0);
		});
	});

	describe("migrate, doctor & admin:password unblocked by install.lock", () => {
		it("allows migrate, doctor, and admin:password when install.lock exists and resolves dynamic STORAGE_ROOT", async () => {
			const tempRoot = await makeTempRoot();
			const customStorageDir = join(tempRoot, "mounted-storage");

			await writeFile(join(tempRoot, "install.lock"), "{}\n", "utf8");
			await chmod(join(tempRoot, "install.lock"), 0o444);
			await writeFile(
				join(tempRoot, ".env"),
				`${renderRootEnvTemplate({
					databaseUrl:
						"postgresql://postgres:postgres@127.0.0.1:5432/cloudstorage",
					redisUrl: "redis://127.0.0.1:6379",
					betterAuthSecret: "a".repeat(48),
					storageEncryptionKey: "b".repeat(48),
				})}\nSTORAGE_ROOT=${customStorageDir}\n`,
				"utf8",
			);

			let migratedUrl = "";
			let doctorUrl = "";
			let resetUrl = "";

			const { deps, outputs } = createIsolatedDeps(tempRoot, {
				db: {
					applyMigrations: async (url) => {
						migratedUrl = url;
					},
					seedInstance: async () => ({
						founderCreated: true,
						founderUsername: FOUNDER_DEFAULTS.username,
						founderEmail: FOUNDER_DEFAULTS.email,
						connectionCreated: true,
					}),
					inspectDoctor: async (url) => {
						doctorUrl = url;
						return {
							founderCount: 1,
							connectionCount: 1,
							hasDefaultConnection: true,
							tableCount: 21,
						};
					},
					resetAdminPassword: async (url, usernameInput, resolvePassword) => {
						resetUrl = url;
						const password = await resolvePassword(usernameInput);
						expect(password).toBe("NewValidPass123!");
						return { username: usernameInput.toLowerCase() };
					},
				},
			});

			await runMigrate(deps);
			expect(migratedUrl).toBe(
				"postgresql://postgres:postgres@127.0.0.1:5432/cloudstorage",
			);

			const doctorReport = await runDoctor(deps);
			expect(doctorReport.ok).toBe(true);
			expect(doctorUrl).toBe(
				"postgresql://postgres:postgres@127.0.0.1:5432/cloudstorage",
			);
			expect(existsSync(customStorageDir)).toBe(true);
			expect(
				outputs.some(
					(line) =>
						line.includes("本地存储目录") &&
						line.includes(resolve(customStorageDir)),
				),
			).toBe(true);

			await runAdminPassword(
				"endmyworld",
				{ password: "NewValidPass123!" },
				deps,
			);
			expect(resetUrl).toBe(
				"postgresql://postgres:postgres@127.0.0.1:5432/cloudstorage",
			);

			// 验证无 .env 时 doctor 不崩溃并返回诊断失败
			const missingEnvRoot = await makeTempRoot();
			const missingReport = await runDoctor(
				createIsolatedDeps(missingEnvRoot).deps,
			);
			expect(missingReport.ok).toBe(false);
			expect(
				missingReport.results.find((r) => r.name === "PostgreSQL")?.ok,
			).toBe(false);
			expect(
				missingReport.results.find((r) => r.name === "本地存储目录")?.detail,
			).toBe(resolveStorageRoot({}, missingEnvRoot));
		});

		it("blocks doctor when required PostgreSQL extensions (vector >= 0.7.0, pg_trgm) are missing or outdated", async () => {
			const tempRoot = await makeTempRoot();
			await writeFile(
				join(tempRoot, ".env"),
				[
					"DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/cloudstorage",
					"REDIS_URL=redis://127.0.0.1:6379",
				].join("\n"),
				"utf8",
			);

			const missingEval = evaluatePostgresExtensions([
				{ name: "pg_trgm", default_version: "1.6", installed_version: "1.6" },
			]);
			expect(missingEval.ok).toBe(false);
			expect(missingEval.fix).toContain("pgvector");

			const { deps, outputs } = createIsolatedDeps(tempRoot, {
				db: {
					applyMigrations: async () => undefined,
					seedInstance: async () => ({
						founderCreated: true,
						founderUsername: FOUNDER_DEFAULTS.username,
						founderEmail: FOUNDER_DEFAULTS.email,
						connectionCreated: true,
					}),
					inspectDoctor: async () => ({
						founderCount: 1,
						connectionCount: 1,
						hasDefaultConnection: true,
						tableCount: 21,
						extensions: missingEval,
					}),
					resetAdminPassword: async () => ({ username: "endmyworld" }),
				},
			});

			const report = await runDoctor(deps);
			expect(report.ok).toBe(false);
			const extResult = report.results.find((r) => r.name === "数据库扩展");
			expect(extResult?.ok).toBe(false);
			expect(extResult?.detail).toContain("vector");
			expect(extResult?.detail).toContain("pgvector");
			expect(outputs.some((line) => line.includes("✗ 数据库扩展"))).toBe(true);
		});
	});
});
