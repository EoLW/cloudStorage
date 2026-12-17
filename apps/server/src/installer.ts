import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

import { hashAuthPassword } from "@cloudstorage/auth";
import {
	account,
	auditLogs,
	checkPostgresExtensions,
	createDb,
	eq,
	evaluatePostgresExtensions,
	type PostgresExtensionRow,
	type PostgresExtensionsCheck,
	probePostgres,
	runMigrations,
	session,
	sql,
	storageConnections,
	user,
} from "@cloudstorage/db";
import { Redis } from "ioredis";
import { z } from "zod";

import { parseEnvFile } from "./load-env";
import {
	checkRedisPolicy,
	formatRedisPolicy,
	type RedisPolicyCheck,
} from "./redis-policy";
import { DEFAULT_REPO_ROOT, resolveStorageRoot } from "./storage-root";

export type PgConnectionInput = {
	host: string;
	port: number;
	database: string;
	user: string;
	password: string;
};

export type RedisConnectionInput = {
	host: string;
	port: number;
	password: string;
};

export type FounderInput = {
	username: string;
	password: string;
	email: string;
	name: string;
};

export type PromptQuestion = {
	type: "text" | "password";
	name: string;
	message: string;
	initial?: string;
	validate?: (value: string) => boolean | string;
};

export type DoctorResult = {
	name: string;
	ok: boolean;
	detail: string;
};

export type DoctorDbInspection = {
	founderCount: number;
	connectionCount: number;
	hasDefaultConnection: boolean;
	tableCount: number;
	extensions?: PostgresExtensionsCheck;
};

export type InstallLockMeta = {
	installedAt: string;
	version: string;
	nodeVersion: string;
	bunVersion: string | null;
};

export type InstallOptions = {
	yes?: boolean;
	skipInstall?: boolean;
};

export type AdminPasswordOptions = {
	password?: string;
};

export type InstallerDeps = {
	repoRoot: string;
	env: Record<string, string | undefined>;
	isTTY: boolean;
	versions: {
		node: string;
		bun?: string;
	};
	prompter: (questions: PromptQuestion[]) => Promise<Record<string, unknown>>;
	probes: {
		checkPostgres: (databaseUrl: string) => Promise<void>;
		checkRedis: (redisUrl: string) => Promise<RedisPolicyCheck>;
	};
	runCommand: (
		command: string,
		args: string[],
		cwd: string,
	) => void | Promise<void>;
	db: {
		applyMigrations: (
			databaseUrl: string,
			migrationsDir: string,
		) => Promise<void>;
		seedInstance: (
			databaseUrl: string,
			founder: FounderInput,
		) => Promise<{
			founderCreated: boolean;
			founderUsername: string;
			founderEmail: string;
			connectionCreated: boolean;
		}>;
		inspectDoctor: (databaseUrl: string) => Promise<DoctorDbInspection>;
		resetAdminPassword: (
			databaseUrl: string,
			usernameInput: string,
			resolvePassword: (username: string) => Promise<string>,
		) => Promise<{ username: string }>;
	};
	io: {
		log: (message: string) => void;
		error: (message: string) => void;
		out: (message: string) => void;
	};
	randomSecret: (bytes?: number) => string;
	now: () => Date;
	appVersion: string;
};

export const PG_DEFAULTS: PgConnectionInput = {
	host: "127.0.0.1",
	port: 5432,
	database: "cloudstorage",
	user: "postgres",
	password: "",
};

export const REDIS_DEFAULTS: RedisConnectionInput = {
	host: "127.0.0.1",
	port: 6379,
	password: "",
};

export const FOUNDER_DEFAULTS: FounderInput = {
	username: "endmyworld",
	password: "12345678",
	email: "cyx.emw@qq.com",
	name: "创始人",
};

const INSTALL_LOCK_FILENAME = "install.lock";
const WEAK_PASSWORDS = new Set([
	"12345678",
	"password",
	"password123",
	"qwerty123",
]);

function newId(prefix: string): string {
	return `${prefix}_${randomBytes(12).toString("hex")}`;
}

export function defaultRandomSecret(bytes = 48): string {
	return randomBytes(bytes).toString("base64url");
}

export function isCiEnv(env: Record<string, string | undefined>): boolean {
	const raw = env.CI?.trim().toLowerCase();
	if (!raw) return false;
	return raw !== "false" && raw !== "0";
}

function isValidPort(raw: string): boolean {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) return false;
	const port = Number.parseInt(trimmed, 10);
	return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function formatUrlHost(host: string): string {
	const trimmed = host.trim();
	if (!trimmed) return "127.0.0.1";
	if (
		trimmed.includes(":") &&
		!trimmed.startsWith("[") &&
		!trimmed.endsWith("]")
	) {
		return `[${trimmed}]`;
	}
	return trimmed;
}

export function buildPostgresUrl(input: PgConnectionInput): string {
	const host = formatUrlHost(input.host);
	const port = Number(input.port);
	const user = encodeURIComponent(input.user.trim() || "postgres");
	const database = encodeURIComponent(input.database.trim() || "cloudstorage");
	const auth =
		input.password.length > 0
			? `${user}:${encodeURIComponent(input.password)}`
			: user;
	return `postgresql://${auth}@${host}:${port}/${database}`;
}

export function parsePostgresUrl(rawUrl?: string): Partial<PgConnectionInput> {
	if (!rawUrl?.trim()) return {};
	try {
		const parsed = new URL(rawUrl.trim());
		if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
			return {};
		}
		const result: Partial<PgConnectionInput> = {};
		const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").trim();
		if (host) result.host = host;
		if (parsed.port && isValidPort(parsed.port)) {
			result.port = Number.parseInt(parsed.port, 10);
		} else {
			result.port = 5432;
		}
		const rawDb = parsed.pathname.replace(/^\//, "");
		if (rawDb) result.database = decodeURIComponent(rawDb);
		if (parsed.username) result.user = decodeURIComponent(parsed.username);
		result.password = parsed.password
			? decodeURIComponent(parsed.password)
			: "";
		return result;
	} catch {
		return {};
	}
}

export function buildRedisUrl(input: RedisConnectionInput): string {
	const host = formatUrlHost(input.host);
	const port = Number(input.port);
	if (!input.password) {
		return `redis://${host}:${port}`;
	}
	return `redis://:${encodeURIComponent(input.password)}@${host}:${port}`;
}

export function parseRedisUrl(rawUrl?: string): Partial<RedisConnectionInput> {
	if (!rawUrl?.trim()) return {};
	try {
		const parsed = new URL(rawUrl.trim());
		if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
			return {};
		}
		const result: Partial<RedisConnectionInput> = {};
		const host = parsed.hostname.replace(/^\[(.*)\]$/, "$1").trim();
		if (host) result.host = host;
		if (parsed.port && isValidPort(parsed.port)) {
			result.port = Number.parseInt(parsed.port, 10);
		} else {
			result.port = 6379;
		}
		result.password = parsed.password
			? decodeURIComponent(parsed.password)
			: "";
		return result;
	} catch {
		return {};
	}
}

export function sanitizeConnectionError(
	error: unknown,
	password?: string,
): string {
	let message = error instanceof Error ? error.message : String(error);
	message = message.replace(/:\/\/([^:@/\s]*):([^@/\s]+)@/g, "://$1:***@");
	if (password && password.length >= 4) {
		message = message.split(password).join("***");
		const encoded = encodeURIComponent(password);
		if (encoded !== password) {
			message = message.split(encoded).join("***");
		}
	}
	return message;
}

function formatEnvValue(value: string): string {
	if (/[\s#"'\\]/.test(value)) {
		return JSON.stringify(value);
	}
	return value;
}

export function renderRootEnvTemplate(values: {
	databaseUrl: string;
	redisUrl: string;
	betterAuthSecret: string;
	storageEncryptionKey: string;
}): string {
	return [
		"# 私人云盘根目录环境变量配置（由 install 生成）",
		"# 仅必填连接串与安全密钥默认生效；其余可选项均以注释形式标明用途与默认值，按需取消注释即可覆盖。",
		"",
		"# 运行环境（development | production | test，默认 development；PM2 生产部署由进程配置注入 production）",
		"# NODE_ENV=development",
		"",
		"# PostgreSQL 数据库连接串（必填）",
		`DATABASE_URL=${formatEnvValue(values.databaseUrl)}`,
		"",
		"# Redis 连接串（必填）",
		`REDIS_URL=${formatEnvValue(values.redisUrl)}`,
		"",
		"# Better Auth 会话签名密钥（必填，至少 32 位随机字符）",
		`BETTER_AUTH_SECRET=${formatEnvValue(values.betterAuthSecret)}`,
		"",
		"# 存储连接凭据加密密钥（必填，至少 32 位随机字符）",
		`STORAGE_ENCRYPTION_KEY=${formatEnvValue(values.storageEncryptionKey)}`,
		"",
		"# 本地存储连接根目录（留空时运行时默认解析为项目根目录下的 storage 目录）",
		'# STORAGE_ROOT=""',
		"",
		"# 跨域来源白名单（默认 * 动态回显请求 Origin；多个来源以英文逗号分隔）",
		'# CORS_ORIGIN="*"',
		"",
		"# 会话 Cookie Secure 标志策略（auto | true | false，默认 auto 按请求协议或 X-Forwarded-Proto 自动判定）",
		"# COOKIE_SECURE=auto",
		"",
		"# 前端公网 API 根地址（留空时默认使用当前访问源 + /api 同源代理）",
		'# API_URL=""',
		"",
		`# Next.js 内置 /api 兜底转发的目标后端地址（默认 http://127.0.0.1:${"$"}{PORT:-3000}）`,
		`# API_INTERNAL_URL="http://127.0.0.1:${"$"}{PORT:-3000}"`,
		"",
		"# 后端 API 服务监听端口（默认 3000）",
		"# PORT=3000",
		"",
		"# Web 前端服务监听端口（默认 3001）",
		"# WEB_PORT=3001",
		"",
	].join("\n");
}

export function readRootEnvSnapshot(
	repoRoot: string,
	processEnv: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
	const fileValues = parseEnvFile(resolve(repoRoot, ".env"));
	const merged: Record<string, string | undefined> = { ...fileValues };
	for (const [key, value] of Object.entries(processEnv)) {
		if (value !== undefined) {
			merged[key] = value;
		}
	}
	return merged;
}

function readPackageVersion(repoRoot: string): string {
	for (const candidate of [
		resolve(repoRoot, "package.json"),
		resolve(repoRoot, "apps/server/package.json"),
	]) {
		try {
			const parsed = JSON.parse(readFileSync(candidate, "utf8")) as {
				version?: unknown;
			};
			if (typeof parsed.version === "string" && parsed.version.trim()) {
				return parsed.version.trim();
			}
		} catch {
			// 忽略缺失或无法解析的 package.json
		}
	}
	return "0.1.0";
}

export async function defaultCheckPostgres(databaseUrl: string): Promise<void> {
	try {
		await probePostgres(databaseUrl, 5000);
	} catch (error) {
		throw new Error(
			`无法连接 PostgreSQL，请检查连接参数。原始错误：${sanitizeConnectionError(error)}`,
		);
	}
	const extensions = await checkPostgresExtensions(databaseUrl, 5000);
	if (!extensions.ok) {
		throw new Error(
			`PostgreSQL 扩展检查未通过：${extensions.detail}。修复指引：${extensions.fix ?? "安装 pgvector >= 0.7.0 与 pg_trgm 扩展"}`,
		);
	}
}

export async function defaultCheckRedis(
	redisUrl: string,
): Promise<RedisPolicyCheck> {
	const redis = new Redis(redisUrl, {
		maxRetriesPerRequest: 1,
		lazyConnect: true,
		enableOfflineQueue: false,
		// 与自检脚本一样用 RESP2，避免握手阶段额外发送 HELLO、CLIENT SETINFO 或 INFO。
		protocol: 2,
		enableReadyCheck: false,
		disableClientInfo: true,
		connectTimeout: 5000,
		commandTimeout: 5000,
		retryStrategy: () => null,
	});
	redis.on("error", () => undefined);
	try {
		await redis.connect();
		const pong = await redis.ping();
		if (pong !== "PONG") {
			throw new Error("PING 未返回 PONG");
		}
		return await checkRedisPolicy(() => redis.info("memory"));
	} catch (error) {
		throw new Error(
			`无法连接 Redis，请检查连接参数。原始错误：${sanitizeConnectionError(error)}`,
		);
	} finally {
		redis.disconnect();
	}
}

function defaultRunCommand(command: string, args: string[], cwd: string): void {
	const result = spawnSync(command, args, {
		cwd,
		stdio: "inherit",
	});
	if (result.status !== 0) {
		throw new Error(`${command} 执行失败（退出码 ${result.status ?? "未知"}）`);
	}
}

async function defaultApplyMigrations(
	databaseUrl: string,
	migrationsDir: string,
): Promise<void> {
	const db = createDb({ DATABASE_URL: databaseUrl });
	try {
		await runMigrations(db, migrationsDir);
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

export function validateFounderInput(founder: FounderInput): {
	username: string;
	password: string;
	email: string;
	name: string;
} {
	if (founder.password.length < 8) {
		throw new Error("创始人密码至少需要 8 个字符");
	}
	const email = founder.email.trim().toLowerCase();
	if (!z.string().email().safeParse(email).success) {
		throw new Error("创始人邮箱格式不正确");
	}
	const username = founder.username.trim().toLowerCase();
	if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
		throw new Error("创始人用户名格式不正确");
	}
	const name = founder.name.trim() || FOUNDER_DEFAULTS.name;
	return {
		username,
		password: founder.password,
		email,
		name,
	};
}

async function defaultSeedInstance(
	databaseUrl: string,
	founderInput: FounderInput,
): Promise<{
	founderCreated: boolean;
	founderUsername: string;
	founderEmail: string;
	connectionCreated: boolean;
}> {
	const founder = validateFounderInput(founderInput);
	const db = createDb({ DATABASE_URL: databaseUrl });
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
					email: founder.email,
					emailVerified: true,
					username: founder.username,
					displayUsername: founderInput.username.trim() || founder.username,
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
				const defaults = await tx
					.select({ id: storageConnections.id })
					.from(storageConnections)
					.where(eq(storageConnections.isDefault, true))
					.limit(1);
				if (!defaults.length && existingConnections[0]) {
					await tx
						.update(storageConnections)
						.set({ isDefault: true })
						.where(eq(storageConnections.id, existingConnections[0].id));
				}
			}
		});

		return {
			founderCreated: Boolean(founderId),
			founderUsername: founder.username,
			founderEmail: founder.email,
			connectionCreated: createdConnection,
		};
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

async function defaultInspectDoctor(
	databaseUrl: string,
): Promise<DoctorDbInspection> {
	const db = createDb({ DATABASE_URL: databaseUrl });
	try {
		await db.execute(sql`select 1`);
		const founders = await db
			.select({ id: user.id })
			.from(user)
			.where(eq(user.role, "founder"));
		const connections = await db.select().from(storageConnections);
		const tables = (await db.execute(
			sql`select count(*)::int as total from information_schema.tables where table_schema = 'public'`,
		)) as unknown as { rows: { total?: number }[] };
		const extRows = (await db.execute(
			sql`select name, default_version, installed_version from pg_available_extensions where name in ('vector', 'pg_trgm') order by name`,
		)) as unknown as { rows: PostgresExtensionRow[] };
		return {
			founderCount: founders.length,
			connectionCount: connections.length,
			hasDefaultConnection: connections.some((row) => row.isDefault),
			tableCount: Number(tables.rows[0]?.total ?? 0),
			extensions: evaluatePostgresExtensions(extRows.rows ?? []),
		};
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

async function defaultResetAdminPassword(
	databaseUrl: string,
	usernameInput: string,
	resolvePassword: (username: string) => Promise<string>,
): Promise<{ username: string }> {
	const db = createDb({ DATABASE_URL: databaseUrl });
	try {
		const username = usernameInput.trim().toLowerCase();
		const rows = await db
			.select()
			.from(user)
			.where(eq(user.username, username))
			.limit(1);
		const target = rows[0];
		if (!target) {
			throw new Error(`未找到用户名 ${usernameInput} 的管理员`);
		}

		const password = await resolvePassword(username);
		if (password.length < 8) {
			throw new Error("密码至少需要 8 个字符");
		}
		if (WEAK_PASSWORDS.has(password.toLowerCase())) {
			throw new Error("密码过于常见");
		}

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

		return { username };
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}
}

export function createDefaultInstallerDeps(
	overrides: Partial<InstallerDeps> = {},
): InstallerDeps {
	const repoRoot = overrides.repoRoot ?? DEFAULT_REPO_ROOT;
	const bunVersion = (globalThis as { Bun?: { version?: string } }).Bun
		?.version;
	return {
		repoRoot,
		env: overrides.env ?? process.env,
		isTTY: overrides.isTTY ?? Boolean(process.stdin.isTTY),
		versions: overrides.versions ?? {
			node: process.versions.node,
			bun: bunVersion,
		},
		prompter:
			overrides.prompter ??
			(async () => {
				throw new Error("当前环境未注入交互式提问器");
			}),
		probes: {
			checkPostgres: overrides.probes?.checkPostgres ?? defaultCheckPostgres,
			checkRedis: overrides.probes?.checkRedis ?? defaultCheckRedis,
		},
		runCommand: overrides.runCommand ?? defaultRunCommand,
		db: {
			applyMigrations: overrides.db?.applyMigrations ?? defaultApplyMigrations,
			seedInstance: overrides.db?.seedInstance ?? defaultSeedInstance,
			inspectDoctor: overrides.db?.inspectDoctor ?? defaultInspectDoctor,
			resetAdminPassword:
				overrides.db?.resetAdminPassword ?? defaultResetAdminPassword,
		},
		io: {
			log: overrides.io?.log ?? ((msg) => console.log(`[setup] ${msg}`)),
			error:
				overrides.io?.error ?? ((msg) => console.error(`[setup] 失败：${msg}`)),
			out: overrides.io?.out ?? ((msg) => console.log(msg)),
		},
		randomSecret: overrides.randomSecret ?? defaultRandomSecret,
		now: overrides.now ?? (() => new Date()),
		appVersion: overrides.appVersion ?? readPackageVersion(repoRoot),
	};
}

function checkRuntime(deps: InstallerDeps): void {
	const nodeMajor = Number.parseInt(deps.versions.node.split(".")[0] ?? "", 10);
	if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
		deps.io.log(
			`警告：当前 Node.js 版本为 v${deps.versions.node}，建议使用 >= 20 LTS 版本`,
		);
	}
	const bunVersion = deps.versions.bun;
	if (!bunVersion) {
		deps.io.log("警告：未检测到 Bun，请使用 Bun >= 1.3（推荐 1.4.5）执行安装");
		return;
	}
	const [majorRaw, minorRaw] = bunVersion.split(".");
	const bunMajor = Number.parseInt(majorRaw ?? "", 10);
	const bunMinor = Number.parseInt(minorRaw ?? "", 10);
	if (
		!Number.isFinite(bunMajor) ||
		!Number.isFinite(bunMinor) ||
		bunMajor < 1 ||
		(bunMajor === 1 && bunMinor < 3)
	) {
		deps.io.log(
			`警告：当前 Bun 版本为 ${bunVersion}，建议使用 >= 1.3（推荐 1.4.5）`,
		);
	}
}

async function promptPostgresInput(
	deps: InstallerDeps,
	defaults: PgConnectionInput,
): Promise<PgConnectionInput> {
	const answers = await deps.prompter([
		{
			type: "text",
			name: "host",
			message: "PostgreSQL 主机地址",
			initial: defaults.host,
			validate: (value) =>
				value.trim().length > 0 || "请输入 PostgreSQL 主机地址",
		},
		{
			type: "text",
			name: "port",
			message: "PostgreSQL 端口",
			initial: String(defaults.port),
			validate: (value) => isValidPort(value) || "请输入有效端口号（1-65535）",
		},
		{
			type: "text",
			name: "database",
			message: "PostgreSQL 数据库名称",
			initial: defaults.database,
			validate: (value) => value.trim().length > 0 || "请输入数据库名称",
		},
		{
			type: "text",
			name: "user",
			message: "PostgreSQL 用户名",
			initial: defaults.user,
			validate: (value) => value.trim().length > 0 || "请输入数据库用户名",
		},
		{
			type: "password",
			name: "password",
			message: "PostgreSQL 密码（留空表示无密码）",
			initial: defaults.password,
		},
	]);

	const rawPort = String(answers.port ?? defaults.port);
	const parsedPort = isValidPort(rawPort)
		? Number.parseInt(rawPort.trim(), 10)
		: defaults.port;

	return {
		host: String(answers.host ?? defaults.host).trim() || defaults.host,
		port: parsedPort,
		database:
			String(answers.database ?? defaults.database).trim() || defaults.database,
		user: String(answers.user ?? defaults.user).trim() || defaults.user,
		password:
			answers.password === undefined
				? defaults.password
				: String(answers.password),
	};
}

async function promptRedisInput(
	deps: InstallerDeps,
	defaults: RedisConnectionInput,
): Promise<RedisConnectionInput> {
	const answers = await deps.prompter([
		{
			type: "text",
			name: "host",
			message: "Redis 主机地址",
			initial: defaults.host,
			validate: (value) => value.trim().length > 0 || "请输入 Redis 主机地址",
		},
		{
			type: "text",
			name: "port",
			message: "Redis 端口",
			initial: String(defaults.port),
			validate: (value) => isValidPort(value) || "请输入有效端口号（1-65535）",
		},
		{
			type: "password",
			name: "password",
			message: "Redis 密码（留空表示无密码）",
			initial: defaults.password,
		},
	]);

	const rawPort = String(answers.port ?? defaults.port);
	const parsedPort = isValidPort(rawPort)
		? Number.parseInt(rawPort.trim(), 10)
		: defaults.port;

	return {
		host: String(answers.host ?? defaults.host).trim() || defaults.host,
		port: parsedPort,
		password:
			answers.password === undefined
				? defaults.password
				: String(answers.password),
	};
}

async function promptFounderInput(deps: InstallerDeps): Promise<FounderInput> {
	const answers = await deps.prompter([
		{
			type: "text",
			name: "username",
			message: "创始人管理员用户名",
			initial: FOUNDER_DEFAULTS.username,
			validate: (value) =>
				/^[a-zA-Z0-9_.-]{3,32}$/.test(value.trim()) ||
				"用户名需为 3-32 位字母、数字或 _.-",
		},
		{
			type: "text",
			name: "email",
			message: "创始人管理员邮箱",
			initial: FOUNDER_DEFAULTS.email,
			validate: (value) =>
				z.string().email().safeParse(value.trim().toLowerCase()).success ||
				"请输入有效的邮箱地址",
		},
		{
			type: "password",
			name: "password",
			message: "创始人管理员初始密码（至少 8 位）",
			initial: FOUNDER_DEFAULTS.password,
			validate: (value) => value.length >= 8 || "密码至少需要 8 个字符",
		},
		{
			type: "text",
			name: "name",
			message: "创始人管理员显示名称",
			initial: FOUNDER_DEFAULTS.name,
			validate: (value) => value.trim().length > 0 || "请输入显示名称",
		},
	]);

	return {
		username: String(answers.username || FOUNDER_DEFAULTS.username),
		email: String(answers.email || FOUNDER_DEFAULTS.email),
		password: String(answers.password || FOUNDER_DEFAULTS.password),
		name: String(answers.name || FOUNDER_DEFAULTS.name),
	};
}

function pickNonEmptyValue(
	key: string,
	env: Record<string, string | undefined>,
	dotEnv: Record<string, string>,
): string {
	const fromEnv = env[key]?.trim();
	if (fromEnv) return fromEnv;
	const fromFile = dotEnv[key]?.trim();
	if (fromFile) return fromFile;
	return "";
}

function resolveSecretValue(
	key: string,
	env: Record<string, string | undefined>,
	dotEnv: Record<string, string>,
	deps: InstallerDeps,
): string {
	const existing = pickNonEmptyValue(key, env, dotEnv);
	if (existing.length >= 32) {
		return existing;
	}
	const generated = deps.randomSecret(48);
	deps.io.log(`已生成 ${key}`);
	return generated;
}

async function probeRedisForInstall(deps: InstallerDeps, url: string) {
	const policy = await deps.probes.checkRedis(url);
	deps.io.log(`Redis 连接正常。${formatRedisPolicy(policy)}`);
}

async function collectAndProbeConnections(
	deps: InstallerDeps,
	interactive: boolean,
	existingDotEnv: Record<string, string>,
): Promise<{ databaseUrl: string; redisUrl: string }> {
	const existingPgRaw = pickNonEmptyValue(
		"DATABASE_URL",
		deps.env,
		existingDotEnv,
	);
	const existingRedisRaw = pickNonEmptyValue(
		"REDIS_URL",
		deps.env,
		existingDotEnv,
	);

	if (!interactive) {
		const databaseUrl =
			existingPgRaw ||
			buildPostgresUrl({
				...PG_DEFAULTS,
				password: "postgres",
			});
		const redisUrl = existingRedisRaw || buildRedisUrl(REDIS_DEFAULTS);

		await deps.probes.checkPostgres(databaseUrl);
		deps.io.log("PostgreSQL 连接正常");
		await probeRedisForInstall(deps, redisUrl);
		return { databaseUrl, redisUrl };
	}

	let pgDefaults: PgConnectionInput = {
		...PG_DEFAULTS,
		...parsePostgresUrl(existingPgRaw),
	};
	let databaseUrl = "";
	while (true) {
		const pgInput = await promptPostgresInput(deps, pgDefaults);
		const candidateUrl = buildPostgresUrl(pgInput);
		try {
			await deps.probes.checkPostgres(candidateUrl);
			deps.io.log("PostgreSQL 连接正常");
			databaseUrl = candidateUrl;
			break;
		} catch (error) {
			deps.io.error(
				`PostgreSQL 连接失败：${sanitizeConnectionError(error, pgInput.password)}，请重新输入连接信息`,
			);
			pgDefaults = {
				host: pgInput.host,
				port: pgInput.port,
				database: pgInput.database,
				user: pgInput.user,
				password: "",
			};
		}
	}

	let redisDefaults: RedisConnectionInput = {
		...REDIS_DEFAULTS,
		...parseRedisUrl(existingRedisRaw),
	};
	let redisUrl = "";
	while (true) {
		const redisInput = await promptRedisInput(deps, redisDefaults);
		const candidateUrl = buildRedisUrl(redisInput);
		try {
			await probeRedisForInstall(deps, candidateUrl);
			redisUrl = candidateUrl;
			break;
		} catch (error) {
			deps.io.error(
				`Redis 连接失败：${sanitizeConnectionError(error, redisInput.password)}，请重新输入连接信息`,
			);
			redisDefaults = {
				host: redisInput.host,
				port: redisInput.port,
				password: "",
			};
		}
	}

	return { databaseUrl, redisUrl };
}

export async function runInstall(
	options: InstallOptions = {},
	partialDeps: Partial<InstallerDeps> = {},
): Promise<void> {
	const deps = createDefaultInstallerDeps(partialDeps);
	const lockPath = resolve(deps.repoRoot, INSTALL_LOCK_FILENAME);

	// 步骤 1：install.lock 门禁（存在即拒绝，不提供强覆选项）
	if (existsSync(lockPath)) {
		throw new Error(
			"检测到根目录已存在 install.lock，当前实例已完成安装，已拒绝重复安装。" +
				"若需版本升级请改用 `bun run setup -- migrate`；" +
				"若确需重新安装，请先手动解除只读并删除锁文件（Linux/macOS: `chmod +w install.lock && rm install.lock`；Windows: `attrib -R install.lock && del install.lock`）。",
		);
	}

	deps.io.log("开始安装私人云盘");

	// 步骤 2：检查运行时版本并安装工作区依赖
	checkRuntime(deps);
	if (!options.skipInstall) {
		deps.io.log("执行 bun install");
		await deps.runCommand("bun", ["install"], deps.repoRoot);
	}

	// 步骤 3：采集并实时校验 PostgreSQL 与 Redis 连通性（写入 .env 之前）
	const interactive = Boolean(deps.isTTY) && !options.yes && !isCiEnv(deps.env);
	const rootEnvPath = resolve(deps.repoRoot, ".env");
	const existingDotEnv = parseEnvFile(rootEnvPath);
	const { databaseUrl, redisUrl } = await collectAndProbeConnections(
		deps,
		interactive,
		existingDotEnv,
	);

	// 步骤 4：生成根目录 .env、环境变量类型、默认存储目录、执行迁移与初始化创始人管理员
	const betterAuthSecret = resolveSecretValue(
		"BETTER_AUTH_SECRET",
		deps.env,
		existingDotEnv,
		deps,
	);
	const storageEncryptionKey = resolveSecretValue(
		"STORAGE_ENCRYPTION_KEY",
		deps.env,
		existingDotEnv,
		deps,
	);
	const envContent = renderRootEnvTemplate({
		databaseUrl,
		redisUrl,
		betterAuthSecret,
		storageEncryptionKey,
	});
	await writeFile(rootEnvPath, envContent, "utf8");
	deps.io.log("已写入根目录 .env 配置文件");

	deps.io.log("执行 bun run env:generate");
	await deps.runCommand("bun", ["run", "env:generate"], deps.repoRoot);

	const mergedEnv = readRootEnvSnapshot(deps.repoRoot, deps.env);
	const storageRoot = resolveStorageRoot(mergedEnv, deps.repoRoot);
	await mkdir(storageRoot, { recursive: true });
	deps.io.log(`已准备本地存储目录：${storageRoot}`);

	const migrationsDir = resolve(deps.repoRoot, "packages/db/src/migrations");
	await deps.db.applyMigrations(databaseUrl, migrationsDir);
	deps.io.log("数据库迁移完成");

	const founder = interactive
		? await promptFounderInput(deps)
		: FOUNDER_DEFAULTS;
	const seeded = await deps.db.seedInstance(databaseUrl, founder);
	if (seeded.founderCreated) {
		deps.io.log(
			`已创建创始人管理员 ${seeded.founderUsername}（邮箱 ${seeded.founderEmail}，首次登录必须修改密码）`,
		);
	} else {
		deps.io.log("已存在管理员，跳过创始人创建（不会覆盖现有数据）");
	}
	if (seeded.connectionCreated) {
		deps.io.log("已创建默认本地存储连接");
	} else {
		deps.io.log("本地存储连接已存在，跳过创建");
	}

	// 步骤 5：全部成功后写入只读 install.lock（0444）
	const lockMeta: InstallLockMeta = {
		installedAt: deps.now().toISOString(),
		version: deps.appVersion,
		nodeVersion: deps.versions.node,
		bunVersion: deps.versions.bun ?? null,
	};
	await writeFile(lockPath, `${JSON.stringify(lockMeta, null, 2)}\n`, "utf8");
	await chmod(lockPath, 0o444);
	deps.io.log(
		"已生成只读 install.lock，安装完成。请运行 bun run dev 启动 Web、API 与 Worker。",
	);
}

export async function runMigrate(
	partialDeps: Partial<InstallerDeps> = {},
): Promise<void> {
	const deps = createDefaultInstallerDeps(partialDeps);
	const mergedEnv = readRootEnvSnapshot(deps.repoRoot, deps.env);
	const databaseUrl = mergedEnv.DATABASE_URL?.trim();
	if (!databaseUrl) {
		throw new Error("未配置 DATABASE_URL，请检查根目录 .env 或环境变量");
	}

	await deps.probes.checkPostgres(databaseUrl);
	deps.io.log("PostgreSQL 连接正常");

	const migrationsDir = resolve(deps.repoRoot, "packages/db/src/migrations");
	await deps.db.applyMigrations(databaseUrl, migrationsDir);
	deps.io.log("数据库迁移完成");
	deps.io.log("迁移命令完成");
}

export async function runDoctor(
	partialDeps: Partial<InstallerDeps> = {},
): Promise<{ ok: boolean; results: DoctorResult[] }> {
	const deps = createDefaultInstallerDeps(partialDeps);
	deps.io.log("开始检查运行环境");
	checkRuntime(deps);

	const mergedEnv = readRootEnvSnapshot(deps.repoRoot, deps.env);
	const results: DoctorResult[] = [];

	const databaseUrl = mergedEnv.DATABASE_URL?.trim();
	if (!databaseUrl) {
		results.push({
			name: "PostgreSQL",
			ok: false,
			detail: "未配置 DATABASE_URL（请先运行安装命令或配置根目录 .env）",
		});
	} else {
		try {
			const inspection = await deps.db.inspectDoctor(databaseUrl);
			results.push({ name: "PostgreSQL", ok: true, detail: "连接正常" });
			if (inspection.extensions) {
				results.push({
					name: "数据库扩展",
					ok: inspection.extensions.ok,
					detail: inspection.extensions.ok
						? inspection.extensions.detail
						: `${inspection.extensions.detail}（修复：${inspection.extensions.fix ?? "安装 pgvector >= 0.7.0 与 pg_trgm"}）`,
				});
			}
			results.push({
				name: "创始人",
				ok: inspection.founderCount === 1,
				detail:
					inspection.founderCount === 1
						? "存在且唯一"
						: `发现 ${inspection.founderCount} 个创始人`,
			});
			results.push({
				name: "存储连接",
				ok: inspection.connectionCount > 0 && inspection.hasDefaultConnection,
				detail: `共 ${inspection.connectionCount} 个连接，${inspection.hasDefaultConnection ? "默认连接正常" : "缺少默认连接"}`,
			});
			results.push({
				name: "数据库表",
				ok: inspection.tableCount >= 15,
				detail: `public 下共 ${inspection.tableCount} 张表`,
			});
		} catch (error) {
			results.push({
				name: "PostgreSQL",
				ok: false,
				detail: sanitizeConnectionError(error),
			});
		}
	}

	const redisUrl = mergedEnv.REDIS_URL?.trim();
	if (!redisUrl) {
		results.push({
			name: "Redis",
			ok: false,
			detail: "未配置 REDIS_URL（请先运行安装命令或配置根目录 .env）",
		});
	} else {
		try {
			const policy = await deps.probes.checkRedis(redisUrl);
			results.push({
				name: "Redis",
				ok: true,
				detail: `连接正常。${formatRedisPolicy(policy)}`,
			});
		} catch (error) {
			results.push({
				name: "Redis",
				ok: false,
				detail: sanitizeConnectionError(error),
			});
		}
	}

	const storageRoot = resolveStorageRoot(mergedEnv, deps.repoRoot);
	try {
		await mkdir(storageRoot, { recursive: true });
		results.push({
			name: "本地存储目录",
			ok: true,
			detail: storageRoot,
		});
	} catch (error) {
		results.push({
			name: "本地存储目录",
			ok: false,
			detail: sanitizeConnectionError(error),
		});
	}

	for (const result of results) {
		deps.io.out(`${result.ok ? "✓" : "✗"} ${result.name}：${result.detail}`);
	}

	return {
		ok: results.every((result) => result.ok),
		results,
	};
}

export async function runAdminPassword(
	usernameInput: string,
	options: AdminPasswordOptions = {},
	partialDeps: Partial<InstallerDeps> = {},
): Promise<void> {
	const deps = createDefaultInstallerDeps(partialDeps);
	const mergedEnv = readRootEnvSnapshot(deps.repoRoot, deps.env);
	const databaseUrl = mergedEnv.DATABASE_URL?.trim();
	if (!databaseUrl) {
		throw new Error("未配置 DATABASE_URL，请检查根目录 .env 或环境变量");
	}

	const resolvePassword = async (username: string): Promise<string> => {
		if (options.password !== undefined && options.password !== "") {
			return options.password;
		}
		if (!deps.isTTY) {
			throw new Error("非交互环境请使用 --password 传入新密码");
		}
		const first = await deps.prompter([
			{
				type: "password",
				name: "value",
				message: `为 ${username} 设置新密码（至少 8 位）`,
			},
		]);
		const second = await deps.prompter([
			{
				type: "password",
				name: "value",
				message: "再次输入新密码",
			},
		]);
		if (!first.value || first.value !== second.value) {
			throw new Error("两次输入的密码不一致");
		}
		return String(first.value);
	};

	const result = await deps.db.resetAdminPassword(
		databaseUrl,
		usernameInput,
		resolvePassword,
	);
	deps.io.log(`已重置 ${result.username} 的密码，并撤销其全部会话`);
}
