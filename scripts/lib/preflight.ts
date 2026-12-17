import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createConnection, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { connect as tlsConnect } from "node:tls";

import { Client } from "pg";

import {
	checkRedisPolicy,
	formatRedisPolicy,
	type RedisPolicyCheck,
} from "../../apps/server/src/redis-policy";
import { envValue, resolveEnv } from "./env";

/**
 * 只读环境预检：数据库、迁移、缓存、端口、服务健康与后台 Worker。
 *
 * 所有检查只做连接/查询，不写入数据库，也不启动或重置任何服务。
 * `verify` 复用 light，`verify:e2e` 复用 heavy，`doctor` 复用单项检查函数。
 */

export type PreflightMode = "light" | "heavy";

export interface PreflightProblem {
	code: string;
	message: string;
	fix: string;
}

export interface MigrationState {
	ok: boolean;
	applied: number;
	pending: string[];
	drifted: string[];
	problems: PreflightProblem[];
	detail: string;
}

export interface PostgresExtensionRow {
	name: string;
	default_version: string | null;
	installed_version: string | null;
}

export interface PostgresExtensionsState {
	ok: boolean;
	detail: string;
	problems: PreflightProblem[];
}

export interface DatabaseInspection {
	ok: boolean;
	detail: string;
	problems: PreflightProblem[];
	extensions: PostgresExtensionsState;
	migrations: MigrationState;
}

export interface PreflightReport {
	ok: boolean;
	mode: PreflightMode;
	problems: PreflightProblem[];
	checks: string[];
}

export interface PreflightOptions {
	/** 仓库根目录；默认当前工作目录。 */
	root?: string;
	/** 显式环境变量（不再读取根 .env）；不传时按「进程环境 > 根 .env」合并。 */
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
}

export interface ServiceInspection {
	problems: PreflightProblem[];
	checks: string[];
}

const DEFAULT_TIMEOUTS = {
	database: 5_000,
	redis: 3_000,
	port: 1_500,
	http: 5_000,
};

const DEFAULT_API_PORT = 3000;
const DEFAULT_WEB_PORT = 3001;
const BULLMQ_PREFIX = "bull";

function toEnvRecord(source: NodeJS.ProcessEnv): Record<string, string> {
	const record: Record<string, string> = {};
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined) record[key] = value;
	}
	return record;
}

/** 错误信息只取第一行，避免把连接堆栈打印给用户。 */
function firstLine(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.split(/\r?\n/)[0]?.trim() || "未知错误";
}

function redactPassword(message: string, connectionString: string): string {
	try {
		const password = decodeURIComponent(new URL(connectionString).password);
		if (!password) return message;
		return message.split(password).join("***");
	} catch {
		return message;
	}
}

function parsePort(raw: string, fallback: number): number {
	const value = Number.parseInt(raw, 10);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

interface DatabaseEndpoint {
	host: string;
	port: number;
	database: string;
}

function databaseEndpoint(connectionString: string): DatabaseEndpoint {
	try {
		const parsed = new URL(connectionString);
		return {
			host: parsed.hostname || "127.0.0.1",
			port: parsePort(parsed.port, 5432),
			database:
				decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "postgres",
		};
	} catch {
		return { host: "未知主机", port: 5432, database: "未知数据库" };
	}
}

function describeDatabaseError(
	error: unknown,
	connectionString: string,
): PreflightProblem {
	const endpoint = databaseEndpoint(connectionString);
	const where = `${endpoint.host}:${endpoint.port}`;
	const code = (error as NodeJS.ErrnoException).code ?? "";
	const message = redactPassword(firstLine(error), connectionString);
	if (code === "3D000") {
		return {
			code: "DB_MISSING",
			message: `数据库 ${endpoint.database} 不存在（${where}）`,
			fix:
				`创建数据库：docker exec pg-dev createdb -U postgres ${endpoint.database}；` +
				"或修改根 .env 的 DATABASE_URL 指向已有数据库",
		};
	}
	if (code === "28P01" || code === "28000") {
		return {
			code: "DB_AUTH_FAILED",
			message: `PostgreSQL 认证失败（${where}）`,
			fix: "核对根 .env 的 DATABASE_URL 用户名与密码；本机 Docker 容器的默认用户是 postgres",
		};
	}
	if (code === "ECONNREFUSED") {
		return {
			code: "DB_UNREACHABLE",
			message: `无法连接 PostgreSQL（${where}）：连接被拒绝`,
			fix:
				"启动本机数据库容器：docker start pg-dev；" +
				"并确认根 .env 的 DATABASE_URL 指向该地址",
		};
	}
	if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
		return {
			code: "DB_UNREACHABLE",
			message: `无法解析 PostgreSQL 主机（${endpoint.host}）`,
			fix: "检查根 .env 的 DATABASE_URL 主机名；本机可运行 docker start pg-dev",
		};
	}
	if (code === "ETIMEDOUT" || /timeout|超时/i.test(message)) {
		return {
			code: "DB_UNREACHABLE",
			message: `连接 PostgreSQL 超时（${where}）`,
			fix: "确认数据库已启动且网络可达：docker start pg-dev",
		};
	}
	return {
		code: "DB_UNREACHABLE",
		message: `无法连接 PostgreSQL（${where}）：${message}`,
		fix:
			"检查数据库是否运行与根 .env 的 DATABASE_URL；" +
			"本机可运行 docker start pg-dev",
	};
}

function migrationBlockedProblems(fix: string): PreflightProblem[] {
	return [
		{
			code: "MIGRATIONS_UNKNOWN",
			message: "数据库不可用，无法检查迁移状态",
			fix,
		},
	];
}

function emptyMigrationState(problems: PreflightProblem[]): MigrationState {
	return {
		ok: false,
		applied: 0,
		pending: [],
		drifted: [],
		problems,
		detail: "数据库不可用，无法检查迁移",
	};
}

function emptyExtensionsState(fix: string): PostgresExtensionsState {
	return {
		ok: false,
		detail: "数据库不可用，无法检查 PostgreSQL 扩展",
		problems: [
			{
				code: "PG_EXTENSIONS_UNKNOWN",
				message: "数据库不可用，无法检查 PostgreSQL 扩展（vector / pg_trgm）",
				fix,
			},
		],
	};
}

const MIN_PGVECTOR_VERSION = [0, 7, 0] as const;
const PGVECTOR_INSTALL_FIX =
	"安装 pgvector >= 0.7.0 与 pg_trgm（Ubuntu/Debian：sudo apt install postgresql-16-pgvector postgresql-contrib；本机 Docker 改用镜像 pgvector/pgvector:pg17）";

function parseExtVersion(raw: string): number[] {
	return raw
		.trim()
		.replace(/^v/i, "")
		.split(/[.+-]/)
		.map((part) => Number.parseInt(part, 10))
		.filter((value) => Number.isFinite(value));
}

function extVersionAtLeast(
	version: string,
	minimum: readonly number[],
): boolean {
	const parts = parseExtVersion(version);
	if (parts.length === 0) return false;
	for (let index = 0; index < minimum.length; index += 1) {
		const current = parts[index] ?? 0;
		const expected = minimum[index] ?? 0;
		if (current > expected) return true;
		if (current < expected) return false;
	}
	return true;
}

/** 评估 PostgreSQL pg_available_extensions 查询结果是否满足 vector >= 0.7.0 与 pg_trgm。 */
export function evaluatePostgresExtensions(
	rows: readonly PostgresExtensionRow[],
): PostgresExtensionsState {
	const byName = new Map(rows.map((row) => [row.name, row]));
	const problems: PreflightProblem[] = [];
	const parts: string[] = [];

	const vectorRow = byName.get("vector");
	if (!vectorRow) {
		problems.push({
			code: "PG_EXTENSION_VECTOR_MISSING",
			message: "PostgreSQL 缺少必需扩展 vector（pgvector >= 0.7.0）",
			fix: PGVECTOR_INSTALL_FIX,
		});
		parts.push("缺少 vector");
	} else {
		const effectiveVersion =
			vectorRow.installed_version ?? vectorRow.default_version ?? "";
		if (
			!effectiveVersion ||
			!extVersionAtLeast(effectiveVersion, MIN_PGVECTOR_VERSION)
		) {
			const canUpgradeInDb =
				Boolean(vectorRow.installed_version) &&
				Boolean(vectorRow.default_version) &&
				extVersionAtLeast(
					vectorRow.default_version ?? "",
					MIN_PGVECTOR_VERSION,
				);
			problems.push({
				code: "PG_EXTENSION_VECTOR_OUTDATED",
				message: `PostgreSQL vector 扩展版本过低（当前 ${effectiveVersion || "未知"}，要求 >= 0.7.0）`,
				fix: canUpgradeInDb
					? "在目标数据库执行：ALTER EXTENSION vector UPDATE;（升级至 >= 0.7.0）"
					: `升级 pgvector 至 >= 0.7.0：${PGVECTOR_INSTALL_FIX}`,
			});
			parts.push(`vector ${effectiveVersion || "未知"}（需 >= 0.7.0）`);
		} else {
			const statusLabel = vectorRow.installed_version ? "已启用" : "可用";
			parts.push(`vector ${effectiveVersion}（${statusLabel}）`);
		}
	}

	const trgmRow = byName.get("pg_trgm");
	if (!trgmRow) {
		problems.push({
			code: "PG_EXTENSION_TRGM_MISSING",
			message: "PostgreSQL 缺少必需扩展 pg_trgm",
			fix: "安装 PostgreSQL contrib 扩展包（如 sudo apt install postgresql-contrib），以提供 pg_trgm 扩展",
		});
		parts.push("缺少 pg_trgm");
	} else {
		const version = trgmRow.installed_version ?? trgmRow.default_version ?? "";
		const statusLabel = trgmRow.installed_version ? "已启用" : "可用";
		parts.push(`pg_trgm ${version || "未知"}（${statusLabel}）`);
	}

	return {
		ok: problems.length === 0,
		detail: parts.join("；"),
		problems,
	};
}

async function inspectPostgresExtensions(
	client: Client,
): Promise<PostgresExtensionsState> {
	try {
		const result = await client.query<PostgresExtensionRow>(
			"select name, default_version, installed_version from pg_available_extensions where name in ('vector', 'pg_trgm') order by name",
		);
		return evaluatePostgresExtensions(result.rows);
	} catch (error) {
		return {
			ok: false,
			detail: `无法查询 PostgreSQL 扩展：${firstLine(error)}`,
			problems: [
				{
					code: "PG_EXTENSIONS_CHECK_FAILED",
					message: `无法查询 PostgreSQL 扩展：${firstLine(error)}`,
					fix: PGVECTOR_INSTALL_FIX,
				},
			],
		};
	}
}

interface LocalMigration {
	name: string;
	hash: string;
}

/** 读取本地迁移文件与内容哈希（drizzle-orm 以文件夹名 + 内容 sha256 记录迁移）。 */
function readLocalMigrations(root: string): LocalMigration[] | null {
	const directory = resolve(root, "packages/db/src/migrations");
	if (!existsSync(directory)) return null;
	const migrations = readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => ({
			name: entry.name,
			path: join(directory, entry.name, "migration.sql"),
		}))
		.filter((entry) => existsSync(entry.path))
		.sort((a, b) => a.name.localeCompare(b.name));
	return migrations.map((entry) => ({
		name: entry.name,
		hash: createHash("sha256").update(readFileSync(entry.path)).digest("hex"),
	}));
}

function summarizeNames(names: readonly string[]): string {
	if (names.length <= 3) return names.join("、");
	return `${names.slice(0, 3).join("、")} 等 ${names.length} 个`;
}

/** 对比本地迁移与 drizzle.__drizzle_migrations 表，判断是否已应用。 */
async function inspectMigrations(
	client: Client,
	root: string,
): Promise<MigrationState> {
	const local = readLocalMigrations(root);
	if (local === null) {
		return {
			ok: false,
			applied: 0,
			pending: [],
			drifted: [],
			problems: [
				{
					code: "MIGRATIONS_DIR_MISSING",
					message: "未找到迁移目录 packages/db/src/migrations",
					fix: "确认仓库完整（重新检出或恢复迁移目录）后重试",
				},
			],
			detail: "未找到迁移目录",
		};
	}
	let rows: { name: string | null; hash: string | null }[];
	try {
		const result = await client.query<{
			name: string | null;
			hash: string | null;
		}>("select name, hash from drizzle.__drizzle_migrations order by id");
		rows = result.rows;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		const message = firstLine(error);
		const missingTable = code === "42P01" || /does not exist/i.test(message);
		if (missingTable) {
			return {
				ok: false,
				applied: 0,
				pending: [],
				drifted: [],
				problems: [
					{
						code: "MIGRATIONS_PENDING",
						message:
							"数据库尚未应用迁移（缺少 drizzle.__drizzle_migrations 表）",
						fix: "在仓库根目录运行：bun run db:migrate（或 bun run setup -- migrate）",
					},
				],
				detail: "迁移未应用",
			};
		}
		return {
			ok: false,
			applied: 0,
			pending: [],
			drifted: [],
			problems: [
				{
					code: "MIGRATIONS_CHECK_FAILED",
					message: `无法读取迁移记录：${message}`,
					fix: "确认数据库用户可读取 drizzle schema 后重试：bun run db:migrate",
				},
			],
			detail: "迁移状态未知",
		};
	}
	const appliedHashes = new Map(
		rows.map((row) => [row.name ?? "", row.hash ?? ""]),
	);
	const pending = local
		.filter((migration) => !appliedHashes.has(migration.name))
		.map((migration) => migration.name);
	const drifted = local
		.filter(
			(migration) =>
				appliedHashes.has(migration.name) &&
				appliedHashes.get(migration.name) !== migration.hash,
		)
		.map((migration) => migration.name);
	const problems: PreflightProblem[] = [];
	if (pending.length > 0) {
		problems.push({
			code: "MIGRATIONS_PENDING",
			message: `还有 ${pending.length} 个迁移未应用：${summarizeNames(pending)}`,
			fix: "在仓库根目录运行：bun run db:migrate（或 bun run setup -- migrate）",
		});
	}
	if (drifted.length > 0) {
		problems.push({
			code: "MIGRATIONS_DRIFT",
			message: `迁移文件内容与数据库记录不一致：${summarizeNames(drifted)}`,
			fix: "确认迁移文件未被修改；如需变更结构，生成新迁移后运行 bun run db:migrate",
		});
	}
	return {
		ok: problems.length === 0,
		applied: local.length - pending.length,
		pending,
		drifted,
		problems,
		detail:
			problems.length === 0
				? `已应用 ${local.length} 个迁移`
				: `待处理 ${pending.length} 个未应用迁移、${drifted.length} 个内容不一致`,
	};
}

/** 检查数据库连通性、数据库是否存在与迁移状态（只读）。 */
export async function inspectDatabase(
	root: string,
	env: Record<string, string>,
	timeoutMs: number = DEFAULT_TIMEOUTS.database,
): Promise<DatabaseInspection> {
	const connectionString = envValue(env, "DATABASE_URL");
	if (!connectionString) {
		const problem: PreflightProblem = {
			code: "ENV_DATABASE_URL_MISSING",
			message: "未配置 DATABASE_URL（根目录 .env 或进程环境）",
			fix:
				"在根目录 .env 中设置 DATABASE_URL=postgresql://用户:密码@127.0.0.1:5432/cloudstorage；" +
				"或运行 bun run setup -- install 生成根 .env",
		};
		return {
			ok: false,
			detail: problem.message,
			problems: [problem],
			extensions: emptyExtensionsState(problem.fix),
			migrations: emptyMigrationState(migrationBlockedProblems(problem.fix)),
		};
	}
	const client = new Client({
		connectionString,
		connectionTimeoutMillis: timeoutMs,
		query_timeout: timeoutMs,
		application_name: "cloudstorage-verify-tools",
	});
	try {
		await client.connect();
	} catch (error) {
		await client.end().catch(() => undefined);
		const problem = describeDatabaseError(error, connectionString);
		return {
			ok: false,
			detail: problem.message,
			problems: [problem],
			extensions: emptyExtensionsState(problem.fix),
			migrations: emptyMigrationState(migrationBlockedProblems(problem.fix)),
		};
	}
	try {
		const versionResult = await client.query("select version()");
		const version = String(versionResult.rows[0]?.version ?? "")
			.split(" ")
			.slice(0, 2)
			.join(" ");
		const endpoint = databaseEndpoint(connectionString);
		const [extensions, migrations] = await Promise.all([
			inspectPostgresExtensions(client),
			inspectMigrations(client, root),
		]);
		return {
			ok: true,
			detail: `${version || "PostgreSQL"}，数据库 ${endpoint.database}`,
			problems: [],
			extensions,
			migrations,
		};
	} catch (error) {
		const problem: PreflightProblem = {
			code: "DB_QUERY_FAILED",
			message: `数据库查询失败（${databaseEndpoint(connectionString).host}）：${firstLine(error)}`,
			fix: "确认数据库可用后重试；连接信息在根 .env 的 DATABASE_URL",
		};
		return {
			ok: false,
			detail: problem.message,
			problems: [problem],
			extensions: emptyExtensionsState(problem.fix),
			migrations: emptyMigrationState(migrationBlockedProblems(problem.fix)),
		};
	} finally {
		await client.end().catch(() => undefined);
	}
}

// ---------------------------------------------------------------------------
// Redis：最小 RESP 客户端（PING、INFO memory 与 CLIENT LIST），避免新增运行时依赖。
// ---------------------------------------------------------------------------

interface RedisReply {
	type: "simple" | "error" | "integer" | "bulk" | "array" | "nil";
	value: string | number | null | RedisReply[];
}

function encodeCommand(args: readonly string[]): Buffer {
	const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, "utf8")];
	for (const arg of args) {
		const data = Buffer.from(arg, "utf8");
		parts.push(
			Buffer.from(`$${data.length}\r\n`, "utf8"),
			data,
			Buffer.from("\r\n", "utf8"),
		);
	}
	return Buffer.concat(parts);
}

function parseReply(
	buffer: Buffer,
	offset = 0,
): { reply: RedisReply; offset: number } | null {
	if (offset >= buffer.length) return null;
	const type = String.fromCharCode(buffer[offset] ?? 0);
	if (type === "+" || type === "-" || type === ":") {
		const lineEnd = buffer.indexOf("\r\n", offset + 1);
		if (lineEnd < 0) return null;
		const text = buffer.subarray(offset + 1, lineEnd).toString("utf8");
		const kind = type === "+" ? "simple" : type === "-" ? "error" : "integer";
		return {
			reply: { type: kind, value: text },
			offset: lineEnd + 2,
		};
	}
	if (type === "$") {
		const lineEnd = buffer.indexOf("\r\n", offset + 1);
		if (lineEnd < 0) return null;
		const length = Number(buffer.subarray(offset + 1, lineEnd).toString());
		if (!Number.isFinite(length) || length < 0) {
			return { reply: { type: "nil", value: null }, offset: lineEnd + 2 };
		}
		const valueStart = lineEnd + 2;
		if (buffer.length < valueStart + length + 2) return null;
		return {
			reply: {
				type: "bulk",
				value: buffer
					.subarray(valueStart, valueStart + length)
					.toString("utf8"),
			},
			offset: valueStart + length + 2,
		};
	}
	if (type === "*") {
		const lineEnd = buffer.indexOf("\r\n", offset + 1);
		if (lineEnd < 0) return null;
		const count = Number(buffer.subarray(offset + 1, lineEnd).toString());
		if (!Number.isFinite(count) || count < 0) {
			return { reply: { type: "nil", value: null }, offset: lineEnd + 2 };
		}
		const values: RedisReply[] = [];
		let cursor = lineEnd + 2;
		for (let index = 0; index < count; index += 1) {
			const parsed = parseReply(buffer, cursor);
			if (!parsed) return null;
			values.push(parsed.reply);
			cursor = parsed.offset;
		}
		return { reply: { type: "array", value: values }, offset: cursor };
	}
	return null;
}

class RespConnection {
	private buffer = Buffer.alloc(0);
	private readonly socket: Socket;
	private readonly pending: {
		resolve: (reply: RedisReply) => void;
		reject: (error: Error) => void;
	}[] = [];
	private closed = false;

	constructor(socket: Socket) {
		this.socket = socket;
		socket.on("data", (chunk: Buffer) => {
			this.buffer = Buffer.concat([this.buffer, chunk]);
			this.drain();
		});
		socket.on("error", (error: Error) => this.fail(error));
		socket.on("close", () => this.fail(new Error("Redis 连接已关闭")));
	}

	command(...args: string[]): Promise<RedisReply> {
		if (this.closed) return Promise.reject(new Error("Redis 连接已关闭"));
		return new Promise((resolvePromise, reject) => {
			this.pending.push({ resolve: resolvePromise, reject });
			this.socket.write(encodeCommand(args));
		});
	}

	close(): void {
		this.closed = true;
		this.socket.destroy();
	}

	private drain(): void {
		while (this.pending.length > 0) {
			const parsed = parseReply(this.buffer);
			if (!parsed) return;
			this.buffer = this.buffer.subarray(parsed.offset);
			const pending = this.pending.shift();
			if (!pending) return;
			if (parsed.reply.type === "error") {
				pending.reject(new Error(String(parsed.reply.value)));
			} else {
				pending.resolve(parsed.reply);
			}
		}
	}

	private fail(error: Error): void {
		if (this.closed) return;
		this.closed = true;
		for (const pending of this.pending) pending.reject(error);
		this.pending.length = 0;
	}
}

async function openRedis(
	url: string,
	timeoutMs: number,
): Promise<RespConnection> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error("REDIS_URL 格式无效");
	}
	if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
		throw new Error(`不支持的 Redis 协议：${parsed.protocol}`);
	}
	const host = parsed.hostname || "127.0.0.1";
	const port = parsePort(parsed.port, 6379);
	const socket =
		parsed.protocol === "rediss:"
			? tlsConnect({ host, port, servername: host })
			: createConnection({ host, port });
	await new Promise<void>((resolvePromise, reject) => {
		const timer = setTimeout(() => {
			socket.destroy();
			reject(new Error("连接超时"));
		}, timeoutMs);
		const onConnect = () => {
			clearTimeout(timer);
			resolvePromise();
		};
		const onError = (error: Error) => {
			clearTimeout(timer);
			reject(error);
		};
		socket.once("connect", onConnect);
		socket.once("error", onError);
	});
	socket.setTimeout(timeoutMs, () =>
		socket.destroy(new Error("Redis 响应超时")),
	);
	const connection = new RespConnection(socket);
	const password = decodeURIComponent(parsed.password || "");
	const username = decodeURIComponent(parsed.username || "");
	if (password) {
		const reply = username
			? await connection.command("AUTH", username, password)
			: await connection.command("AUTH", password);
		if (reply.type === "error") {
			connection.close();
			throw new Error(`Redis AUTH 失败：${String(reply.value)}`);
		}
	}
	const database = Number(parsed.pathname.replace(/^\//, "") || "0");
	if (Number.isFinite(database) && database > 0) {
		const reply = await connection.command("SELECT", String(database));
		if (reply.type === "error") {
			connection.close();
			throw new Error(`Redis SELECT 失败：${String(reply.value)}`);
		}
	}
	return connection;
}

function redisEndpointLabel(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.hostname || "127.0.0.1"}:${parsePort(parsed.port, 6379)}`;
	} catch {
		return "REDIS_URL";
	}
}

/** 只读探测 Redis，分别报告连通性和内存淘汰策略。 */
export async function inspectRedis(
	url: string,
	timeoutMs: number = DEFAULT_TIMEOUTS.redis,
): Promise<
	{ ok: true; policy: RedisPolicyCheck } | { ok: false; error: string }
> {
	if (!url.trim()) return { ok: false, error: "未配置 REDIS_URL" };
	let connection: RespConnection | undefined;
	try {
		const redis = await openRedis(url, timeoutMs);
		connection = redis;
		const reply = await redis.command("PING");
		if (reply.type === "simple" && reply.value === "PONG") {
			const policy = await checkRedisPolicy(async () => {
				const info = await redis.command("INFO", "memory");
				return typeof info.value === "string" ? info.value : "";
			});
			return { ok: true, policy };
		}
		return {
			ok: false,
			error:
				reply.type === "error"
					? String(reply.value)
					: `PING 响应异常：${String(reply.value)}`,
		};
	} catch (error) {
		return { ok: false, error: firstLine(error) };
	} finally {
		connection?.close();
	}
}

/** TCP 连接探测：判断端口是否已有服务监听。 */
export function checkPort(
	port: number,
	host = "127.0.0.1",
	timeoutMs: number = DEFAULT_TIMEOUTS.port,
): Promise<boolean> {
	return new Promise((resolvePromise) => {
		const socket = createConnection({ host, port });
		let settled = false;
		const finish = (listening: boolean) => {
			if (settled) return;
			settled = true;
			socket.destroy();
			resolvePromise(listening);
		};
		socket.setTimeout(timeoutMs, () => finish(false));
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

interface HttpResponse {
	status: number;
	body: string;
}

function getUrl(url: string, timeoutMs: number): Promise<HttpResponse> {
	return new Promise((resolvePromise, reject) => {
		const request = httpRequest(
			url,
			{ method: "GET", timeout: timeoutMs },
			(response) => {
				const chunks: Buffer[] = [];
				let size = 0;
				response.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size <= 1024 * 1024) chunks.push(chunk);
				});
				response.on("end", () => {
					resolvePromise({
						status: response.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
				response.on("error", reject);
			},
		);
		request.on("timeout", () => request.destroy(new Error("请求超时")));
		request.on("error", reject);
		request.end();
	});
}

async function inspectApiHealth(
	port: number,
	timeoutMs: number,
): Promise<{ detail?: string; problem?: PreflightProblem }> {
	try {
		const response = await getUrl(`http://127.0.0.1:${port}/health`, timeoutMs);
		if (response.status === 200) {
			try {
				const body = JSON.parse(response.body) as { status?: string };
				if (body.status === "ok") return { detail: "API /health 正常" };
			} catch {
				// 非 JSON 响应按未通过处理
			}
		}
		let detail = `HTTP ${response.status}`;
		try {
			const body = JSON.parse(response.body) as Record<string, unknown>;
			detail =
				`HTTP ${response.status}，database=${String(body.database)} ` +
				`redis=${String(body.redis)} storage=${String(body.storage)} ` +
				`queue=${String(body.queue)}`;
		} catch {
			// 保留 HTTP 状态码
		}
		return {
			problem: {
				code: "API_HEALTH_FAILED",
				message: `API /health 未通过（${detail}）`,
				fix:
					"查看 API 进程输出（bun run dev 终端）中 database/redis/storage/queue 的状态；" +
					"修复后重新运行",
			},
		};
	} catch (error) {
		return {
			problem: {
				code: "API_HEALTH_FAILED",
				message: `API /health 请求失败（127.0.0.1:${port}）：${firstLine(error)}`,
				fix: "确认 API 已启动并监听该端口：bun run dev",
			},
		};
	}
}

async function inspectWebHome(
	port: number,
	timeoutMs: number,
): Promise<{ detail?: string; problem?: PreflightProblem }> {
	try {
		const response = await getUrl(`http://127.0.0.1:${port}/`, timeoutMs);
		if (response.status >= 200 && response.status < 400) {
			return { detail: "Web 首页可访问" };
		}
		return {
			problem: {
				code: "WEB_UNREACHABLE",
				message: `Web 首页返回 HTTP ${response.status}（127.0.0.1:${port}）`,
				fix: "查看 Web 进程输出并重启：bun run dev（或 bun run dev:web）",
			},
		};
	} catch (error) {
		return {
			problem: {
				code: "WEB_UNREACHABLE",
				message: `Web 首页请求失败（127.0.0.1:${port}）：${firstLine(error)}`,
				fix: "确认 Web 已启动并监听该端口：bun run dev",
			},
		};
	}
}

/** 从 apps/server/src/worker.ts 读取真实 BullMQ 队列名（不硬编码）。 */
export function readQueueName(root: string): string | null {
	const workerPath = resolve(root, "apps/server/src/worker.ts");
	if (!existsSync(workerPath)) return null;
	const source = readFileSync(workerPath, "utf8");
	const match = /new Worker\(\s*["']([^"']+)["']/.exec(source);
	return match?.[1] ?? null;
}

/**
 * 判断 BullMQ Worker 是否在线：读取 Redis CLIENT LIST 中带
 * `<prefix>:<base64(队列名)>:w:` 前缀的连接（BullMQ 的只读等价方式）。
 */
export async function inspectWorker(
	redisUrl: string,
	queueName: string,
	timeoutMs: number = DEFAULT_TIMEOUTS.redis,
): Promise<{ online: boolean; workers: number; error?: string }> {
	if (!redisUrl.trim()) {
		return { online: false, workers: 0, error: "未配置 REDIS_URL" };
	}
	let connection: RespConnection | undefined;
	try {
		connection = await openRedis(redisUrl, timeoutMs);
		const reply = await connection.command("CLIENT", "LIST");
		if (reply.type !== "bulk") {
			return {
				online: false,
				workers: 0,
				error:
					reply.type === "error" ? String(reply.value) : "无法读取连接列表",
			};
		}
		// BullMQ 6 通过 CLIENT LIST 的 name 发现 Worker：未命名 Worker 使用
		// `<prefix>:<base64(队列名)>`，命名 Worker 追加 `:w:<name>` 后缀。
		const baseName = `${BULLMQ_PREFIX}:${Buffer.from(queueName).toString("base64")}`;
		const workerPrefix = `${baseName}:w:`;
		const workers = String(reply.value)
			.split(/\r?\n/)
			.map((line) => /(?:^|\s)name=(\S+)/.exec(line)?.[1])
			.filter((name): name is string => Boolean(name))
			.filter(
				(name) => name === baseName || name.startsWith(workerPrefix),
			).length;
		return { online: workers > 0, workers };
	} catch (error) {
		return { online: false, workers: 0, error: firstLine(error) };
	} finally {
		connection?.close();
	}
}

/** 检查 Web/API 端口、健康接口、首页与后台 Worker。 */
export async function inspectServices(
	root: string,
	env: Record<string, string>,
	redisOk: boolean,
	timeoutMs: number = DEFAULT_TIMEOUTS.http,
): Promise<ServiceInspection> {
	const apiPort = parsePort(
		envValue(env, "PORT", String(DEFAULT_API_PORT)),
		DEFAULT_API_PORT,
	);
	const webPort = parsePort(
		envValue(env, "WEB_PORT", String(DEFAULT_WEB_PORT)),
		DEFAULT_WEB_PORT,
	);
	const problems: PreflightProblem[] = [];
	const checks: string[] = [];
	const [apiListening, webListening] = await Promise.all([
		checkPort(apiPort),
		checkPort(webPort),
	]);
	if (!apiListening) {
		problems.push({
			code: "API_PORT_CLOSED",
			message: `API 端口 ${apiPort} 未监听`,
			fix: "启动 Web 与 API：bun run dev；只启动 API：bun run dev:server",
		});
	}
	if (!webListening) {
		problems.push({
			code: "WEB_PORT_CLOSED",
			message: `Web 端口 ${webPort} 未监听`,
			fix: "启动 Web：bun run dev（或 bun run dev:web）",
		});
	}
	if (apiListening) {
		const health = await inspectApiHealth(apiPort, timeoutMs);
		if (health.problem) problems.push(health.problem);
		else if (health.detail) checks.push(health.detail);
	}
	if (webListening) {
		const web = await inspectWebHome(webPort, timeoutMs);
		if (web.problem) problems.push(web.problem);
		else if (web.detail) checks.push(web.detail);
	}
	const queueName = readQueueName(root);
	if (!queueName) {
		problems.push({
			code: "WORKER_CONFIG_UNKNOWN",
			message: "无法从 apps/server/src/worker.ts 解析 BullMQ 队列名",
			fix: "确认 apps/server/src/worker.ts 完整（队列名由 new Worker(...) 定义）",
		});
	} else if (redisOk) {
		const worker = await inspectWorker(envValue(env, "REDIS_URL"), queueName);
		if (worker.online) {
			checks.push(
				`BullMQ Worker 在线（队列 ${queueName}，${worker.workers} 个连接）`,
			);
		} else {
			problems.push({
				code: "WORKER_OFFLINE",
				message: `BullMQ Worker 未在线（队列 ${queueName}）${
					worker.error ? `：${worker.error}` : ""
				}`,
				fix: "启动后台 Worker：bun run dev:worker",
			});
		}
	}
	return { problems, checks };
}

/**
 * 运行预检。
 *
 * - light：数据库连通、数据库存在、迁移已应用（`verify` 使用）。
 * - heavy：light + Redis、端口、API /health、Web 首页、BullMQ Worker（`verify:e2e` 使用）。
 */
export async function preflight(
	mode: PreflightMode,
	options: PreflightOptions = {},
): Promise<PreflightReport> {
	const root = resolve(options.root ?? process.cwd());
	const env = options.env ? toEnvRecord(options.env) : resolveEnv(root);
	const problems: PreflightProblem[] = [];
	const checks: string[] = [];

	const database = await inspectDatabase(
		root,
		env,
		options.timeoutMs ?? DEFAULT_TIMEOUTS.database,
	);
	if (database.ok) {
		checks.push(`PostgreSQL 可用（${database.detail}）`);
		if (database.migrations.ok) {
			checks.push(database.migrations.detail);
		} else {
			problems.push(...database.migrations.problems);
		}
	} else {
		problems.push(...database.problems);
	}

	if (mode === "heavy") {
		const redisUrl = envValue(env, "REDIS_URL");
		let redisOk = false;
		if (!redisUrl) {
			problems.push({
				code: "ENV_REDIS_URL_MISSING",
				message: "未配置 REDIS_URL（根目录 .env 或进程环境）",
				fix:
					"在根目录 .env 中设置 REDIS_URL=redis://127.0.0.1:6379；" +
					"或运行 bun run setup -- install 生成根 .env",
			});
		} else {
			const redis = await inspectRedis(
				redisUrl,
				options.timeoutMs ?? DEFAULT_TIMEOUTS.redis,
			);
			if (redis.ok) {
				checks.push("Redis 可用（PING）", formatRedisPolicy(redis.policy));
				redisOk = true;
			} else {
				problems.push({
					code: "REDIS_UNREACHABLE",
					message: `无法连接 Redis（${redisEndpointLabel(redisUrl)}）：${
						redis.error ?? "未知原因"
					}`,
					fix:
						"启动本机缓存容器：docker start redis-dev；" +
						"并确认根 .env 的 REDIS_URL 指向该地址",
				});
			}
		}
		const services = await inspectServices(
			root,
			env,
			redisOk,
			options.timeoutMs ?? DEFAULT_TIMEOUTS.http,
		);
		checks.push(...services.checks);
		problems.push(...services.problems);
	}

	return { ok: problems.length === 0, mode, problems, checks };
}
