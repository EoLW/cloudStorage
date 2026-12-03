import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	auditLogs,
	createDb,
	eq,
	runMigrations,
	session,
	sql,
	storageConnections,
	user,
} from "@cloudstorage/db";
import { Redis } from "ioredis";
import prompts from "prompts";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";
import { z } from "zod";

import { ENV } from "./env.server";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SERVER_ENV_PATH = resolve(REPO_ROOT, "apps/server/.env");
const MIGRATIONS_DIR = resolve(REPO_ROOT, "packages/db/src/migrations");
const STORAGE_DIR = resolve(REPO_ROOT, "storage");

const FOUNDER_DEFAULTS = {
	username: "endmyworld",
	password: "12345678",
	email: "cyx.emw@qq.com",
	name: "创始人",
};

function log(message: string): void {
	console.log(`[setup] ${message}`);
}

function fail(message: string): never {
	console.error(`[setup] 失败：${message}`);
	process.exit(1);
}

function newId(prefix: string): string {
	return `${prefix}_${randomBytes(12).toString("hex")}`;
}

function randomSecret(bytes = 48): string {
	return randomBytes(bytes).toString("base64url");
}

function runCommand(command: string, args: string[]): void {
	log(`执行 ${command} ${args.join(" ")}`);
	const result = spawnSync(command, args, {
		cwd: REPO_ROOT,
		stdio: "inherit",
		shell: process.platform === "win32",
	});
	if (result.status !== 0) {
		throw new Error(`${command} 执行失败（退出码 ${result.status ?? "未知"}）`);
	}
}

function checkRuntime(): void {
	const nodeMajor = Number(process.versions.node.split(".")[0]);
	if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
		log(`警告：当前 Node.js 版本为 ${process.version}，建议使用 LTS 版本`);
	}
	const bunVersion = (globalThis as { Bun?: { version?: string } }).Bun
		?.version;
	if (!bunVersion) {
		log("警告：未检测到 Bun，请使用 Bun 1.4.5 执行安装");
	} else if (!bunVersion.startsWith("1.4")) {
		log(`警告：当前 Bun 版本为 ${bunVersion}，推荐 1.4.5`);
	}
}

async function checkDatabase(): Promise<void> {
	const db = createDb({ DATABASE_URL: ENV.DATABASE_URL });
	try {
		await db.execute(sql`select 1`);
		log("PostgreSQL 连接正常");
	} catch (error) {
		throw new Error(
			`无法连接 PostgreSQL，请检查 DATABASE_URL。原始错误：${(error as Error).message}`,
		);
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

async function checkRedis(): Promise<void> {
	const redis = new Redis(ENV.REDIS_URL, {
		maxRetriesPerRequest: 1,
		lazyConnect: true,
		enableOfflineQueue: false,
	});
	try {
		await redis.connect();
		const pong = await redis.ping();
		if (pong !== "PONG") throw new Error("PING 未返回 PONG");
		log("Redis 连接正常");
	} catch (error) {
		throw new Error(
			`无法连接 Redis，请检查 REDIS_URL。原始错误：${(error as Error).message}`,
		);
	} finally {
		await redis.quit().catch(() => undefined);
	}
}

async function ensureEnvSecrets(): Promise<void> {
	let content: string;
	try {
		content = await readFile(SERVER_ENV_PATH, "utf8");
	} catch {
		content = "";
	}
	const lines = content.split(/\r?\n/);
	const ensure = (key: string, bytes = 48) => {
		const index = lines.findIndex((line) => line.startsWith(`${key}=`));
		const value = index >= 0 ? (lines[index]?.split("=")[1] ?? "") : "";
		if (!value || value.length < 32) {
			const generated = `${key}=${randomSecret(bytes)}`;
			if (index >= 0) lines[index] = generated;
			else lines.push(generated);
			log(`已生成 ${key}`);
		}
	};
	ensure("BETTER_AUTH_SECRET", 48);
	ensure("STORAGE_ENCRYPTION_KEY", 48);
	const storageIndex = lines.findIndex((line) =>
		line.startsWith("STORAGE_ROOT="),
	);
	if (storageIndex >= 0 && !lines[storageIndex]?.split("=")[1]) {
		lines[storageIndex] = `STORAGE_ROOT=${STORAGE_DIR.replace(/\\/g, "/")}`;
	}
	await writeFile(
		SERVER_ENV_PATH,
		`${lines.join("\n").replace(/\n+$/, "")}\n`,
		"utf8",
	);
}

async function applyMigrations(): Promise<void> {
	const db = createDb({ DATABASE_URL: ENV.DATABASE_URL });
	try {
		await runMigrations(db, MIGRATIONS_DIR);
		log("数据库迁移完成");
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

type FounderInput = typeof FOUNDER_DEFAULTS;

async function resolveFounderInput(
	interactive: boolean,
): Promise<FounderInput> {
	if (!interactive) return FOUNDER_DEFAULTS;
	const answers = await prompts([
		{
			type: "text",
			name: "username",
			message: "创始人用户名",
			initial: FOUNDER_DEFAULTS.username,
		},
		{
			type: "text",
			name: "email",
			message: "创始人邮箱",
			initial: FOUNDER_DEFAULTS.email,
		},
		{
			type: "password",
			name: "password",
			message: "创始人初始密码（至少 8 位）",
			initial: FOUNDER_DEFAULTS.password,
		},
		{
			type: "text",
			name: "name",
			message: "创始人显示名称",
			initial: FOUNDER_DEFAULTS.name,
		},
	]);
	return {
		username: String(answers.username || FOUNDER_DEFAULTS.username),
		email: String(answers.email || FOUNDER_DEFAULTS.email),
		password: String(answers.password || FOUNDER_DEFAULTS.password),
		name: String(answers.name || FOUNDER_DEFAULTS.name),
	};
}

async function seedInstance(founder: FounderInput): Promise<void> {
	if (founder.password.length < 8) fail("创始人密码至少需要 8 个字符");
	const email = founder.email.trim().toLowerCase();
	if (!z.string().email().safeParse(email).success)
		fail("创始人邮箱格式不正确");
	const username = founder.username.trim().toLowerCase();
	if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) fail("创始人用户名格式不正确");

	const db = createDb({ DATABASE_URL: ENV.DATABASE_URL });
	try {
		const existingUsers = await db.select({ id: user.id }).from(user).limit(1);
		const existingConnections = await db
			.select({ id: storageConnections.id })
			.from(storageConnections)
			.limit(5);
		let founderId: string | null = null;
		let createdConnection = false;

		await db.transaction(async (tx) => {
			if (!existingUsers.length) {
				founderId = newId("usr");
				const passwordHash = await hashAuthPassword(founder.password);
				await tx.insert(user).values({
					id: founderId,
					name: founder.name,
					email,
					emailVerified: true,
					username,
					displayUsername: founder.username,
					role: "founder",
					mustChangePassword: true,
					disabled: false,
					createdAt: new Date(),
					updatedAt: new Date(),
				});
				await tx.insert(account).values({
					id: newId("acc"),
					accountId: founderId,
					providerId: "credential",
					userId: founderId,
					password: passwordHash,
					createdAt: new Date(),
					updatedAt: new Date(),
				});
			}
			if (!existingConnections.length) {
				await tx.insert(storageConnections).values({
					id: newId("conn"),
					name: "本地存储",
					type: "local",
					isDefault: true,
					basePath: "storage",
					bucket: null,
					region: null,
					endpoint: null,
					accessKeyMasked: null,
					credentialsEncrypted: null,
					forcePathStyle: false,
					quotaBytes: null,
					enabled: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				});
				createdConnection = true;
			} else {
				const defaults = existingConnections.length
					? await tx
							.select({ id: storageConnections.id })
							.from(storageConnections)
							.where(eq(storageConnections.isDefault, true))
							.limit(1)
					: [];
				if (!defaults.length && existingConnections[0]) {
					await tx
						.update(storageConnections)
						.set({ isDefault: true })
						.where(eq(storageConnections.id, existingConnections[0].id));
				}
			}
		});

		if (founderId) {
			log(`已创建创始人 ${username}（邮箱 ${email}，首次登录必须修改密码）`);
		} else {
			log("已存在管理员，跳过创始人创建（不会覆盖现有数据）");
		}
		if (createdConnection) log("已创建默认本地存储连接");
		else log("本地存储连接已存在，跳过创建");
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

async function commandInstall(argv: {
	yes?: boolean;
	skipInstall?: boolean;
}): Promise<void> {
	log("开始安装私人云盘");
	checkRuntime();
	await checkDatabase();
	await checkRedis();
	await ensureEnvSecrets();

	if (!argv.skipInstall) {
		try {
			runCommand("bun", ["install"]);
		} catch (error) {
			fail((error as Error).message);
		}
	}
	try {
		runCommand("bun", ["run", "env:generate"]);
	} catch (error) {
		fail((error as Error).message);
	}
	await mkdir(STORAGE_DIR, { recursive: true });
	await applyMigrations();
	const interactive =
		Boolean(process.stdin.isTTY) && !argv.yes && !process.env.CI;
	const founder = await resolveFounderInput(interactive);
	await seedInstance(founder);
	log("安装完成。请运行 bun run dev 启动 Web、API 与 Worker。");
}

async function commandMigrate(): Promise<void> {
	await checkDatabase();
	await applyMigrations();
	log("迁移命令完成");
}

async function commandDoctor(): Promise<void> {
	log("开始检查运行环境");
	checkRuntime();
	const results: { name: string; ok: boolean; detail: string }[] = [];
	const db = createDb({ DATABASE_URL: ENV.DATABASE_URL });
	try {
		await db.execute(sql`select 1`);
		results.push({ name: "PostgreSQL", ok: true, detail: "连接正常" });
		const founders = await db
			.select({ id: user.id })
			.from(user)
			.where(eq(user.role, "founder"));
		results.push({
			name: "创始人",
			ok: founders.length === 1,
			detail:
				founders.length === 1
					? "存在且唯一"
					: `发现 ${founders.length} 个创始人`,
		});
		const connections = await db.select().from(storageConnections);
		const hasDefault = connections.some((row) => row.isDefault);
		results.push({
			name: "存储连接",
			ok: connections.length > 0 && hasDefault,
			detail: `共 ${connections.length} 个连接，${hasDefault ? "默认连接正常" : "缺少默认连接"}`,
		});
		const tables = (await db.execute(
			sql`select count(*)::int as total from information_schema.tables where table_schema = 'public'`,
		)) as unknown as { rows: { total?: number }[] };
		const total = Number(
			(tables.rows[0] as { total?: number } | undefined)?.total ?? 0,
		);
		results.push({
			name: "数据库表",
			ok: total >= 15,
			detail: `public 下共 ${total} 张表`,
		});
	} catch (error) {
		results.push({
			name: "PostgreSQL",
			ok: false,
			detail: (error as Error).message,
		});
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
	try {
		await checkRedis();
		results.push({ name: "Redis", ok: true, detail: "连接正常" });
	} catch (error) {
		results.push({
			name: "Redis",
			ok: false,
			detail: (error as Error).message,
		});
	}
	try {
		await mkdir(STORAGE_DIR, { recursive: true });
		results.push({ name: "本地存储目录", ok: true, detail: STORAGE_DIR });
	} catch (error) {
		results.push({
			name: "本地存储目录",
			ok: false,
			detail: (error as Error).message,
		});
	}
	for (const result of results) {
		console.log(`${result.ok ? "✓" : "✗"} ${result.name}：${result.detail}`);
	}
	if (results.some((result) => !result.ok)) process.exitCode = 1;
}

async function commandAdminPassword(
	usernameInput: string,
	argv: { password?: string },
): Promise<void> {
	const db = createDb({ DATABASE_URL: ENV.DATABASE_URL });
	try {
		const username = usernameInput.trim().toLowerCase();
		const rows = await db
			.select()
			.from(user)
			.where(eq(user.username, username))
			.limit(1);
		const target = rows[0];
		if (!target) fail(`未找到用户名 ${usernameInput} 的管理员`);

		let password = argv.password;
		if (!password) {
			if (!process.stdin.isTTY) {
				fail("非交互环境请使用 --password 传入新密码");
			}
			const first = await prompts({
				type: "password",
				name: "value",
				message: `为 ${username} 设置新密码（至少 8 位）`,
			});
			const second = await prompts({
				type: "password",
				name: "value",
				message: "再次输入新密码",
			});
			if (!first.value || first.value !== second.value)
				fail("两次输入的密码不一致");
			password = String(first.value);
		}
		if (password.length < 8) fail("密码至少需要 8 个字符");
		const weak = ["12345678", "password", "password123", "qwerty123"];
		if (weak.includes(password.toLowerCase())) fail("密码过于常见");

		const passwordHash = await hashAuthPassword(password);
		const accounts = await db
			.select()
			.from(account)
			.where(eq(account.userId, target.id));
		const credential = accounts.find((row) => row.providerId === "credential");
		await db.transaction(async (tx) => {
			if (credential) {
				await tx
					.update(account)
					.set({ password: passwordHash, updatedAt: new Date() })
					.where(eq(account.id, credential.id));
			} else {
				await tx.insert(account).values({
					id: newId("acc"),
					accountId: target.id,
					providerId: "credential",
					userId: target.id,
					password: passwordHash,
					createdAt: new Date(),
					updatedAt: new Date(),
				});
			}
			await tx
				.update(user)
				.set({ mustChangePassword: true, updatedAt: new Date() })
				.where(eq(user.id, target.id));
			await tx.delete(session).where(eq(session.userId, target.id));
			await tx.insert(auditLogs).values({
				id: newId("audit"),
				actorId: target.id,
				actorName: target.name,
				action: "cli.password_reset",
				resourceType: "user",
				resourceId: target.id,
				metadata: { username: target.username, source: "cli" },
				ip: "cli",
				createdAt: new Date(),
			});
		});
		log(`已重置 ${username} 的密码，并撤销其全部会话`);
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

async function main(): Promise<void> {
	await yargs(hideBin(process.argv))
		.scriptName("cloudstorage")
		.usage("$0 <command>")
		.command(
			"install",
			"检查环境、安装依赖、执行迁移并创建默认实例",
			(builder) =>
				builder
					.option("yes", {
						type: "boolean",
						default: false,
						describe: "使用默认值非交互安装",
					})
					.option("skip-install", {
						type: "boolean",
						default: false,
						describe: "跳过 bun install",
					}),
			(argv) => commandInstall(argv),
		)
		.command(
			"admin:password <username>",
			"重置指定管理员的密码",
			(builder) =>
				builder
					.positional("username", { type: "string", demandOption: true })
					.option("password", {
						type: "string",
						describe: "非交互模式下直接传入新密码",
					}),
			(argv) => commandAdminPassword(String(argv.username), argv),
		)
		.command(
			"doctor",
			"检查数据库、Redis、存储与创始人状态",
			() => undefined,
			() => commandDoctor(),
		)
		.command(
			"migrate",
			"执行数据库迁移",
			() => undefined,
			() => commandMigrate(),
		)
		.demandCommand(1, "请指定命令：install、admin:password、doctor 或 migrate")
		.strict()
		.help()
		.parseAsync();
}

void main();
