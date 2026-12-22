import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
	link,
	mkdir,
	open,
	readdir,
	readFile,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { basename, resolve } from "node:path";
import { resolveEnv } from "./env";
import { runCommand } from "./exec";
import { createLineSplitter } from "./logs";
import {
	type OptionReader,
	redactDiagnostic,
	type UsageError,
} from "./tool-options";

export const driverOptions = {
	driver: "auto|native|docker",
	"docker-container": "容器名",
};

const validContainer = (name: string) =>
	/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(name);

/** 参数错误按命令行用法错误退出，环境配置错误由 databaseConfig 单独报告。 */
export function validateDriverOptions(get: OptionReader, invalid: UsageError) {
	if (!["auto", "native", "docker"].includes(get("driver") ?? "auto"))
		invalid("驱动仅支持 auto、native、docker");
	const container = get("docker-container");
	if (container !== undefined && !validContainer(container))
		invalid("容器名称无效");
}

/** 获取归档和报告所需的版本信息，未安装 Git 时允许留空。 */
export async function gitInfo(root: string) {
	async function git(...args: string[]) {
		const result = await runCommand("git", args, {
			cwd: root,
			mode: "capture",
		}).catch(() => null);
		return result?.code === 0 ? result.stdout.trim() || "HEAD" : null;
	}
	return {
		gitBranch: await git("branch", "--show-current"),
		gitCommit: await git("rev-parse", "HEAD"),
	};
}

/** 解析数据库连接与备份配置。对外展示时仅使用 summary 返回的非敏感字段。 */
export function databaseConfig(root: string, get: OptionReader) {
	const env = resolveEnv(root);
	const timeoutMs = Number(env.CLOUDSTORAGE_DB_TOOL_TIMEOUT_MS ?? 1_800_000);
	if (
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 2_147_483_647
	)
		throw new Error(
			"CLOUDSTORAGE_DB_TOOL_TIMEOUT_MS 必须为 1 到 2147483647 之间的整数",
		);
	const container =
		get("docker-container") || env.CLOUDSTORAGE_PG_DOCKER_CONTAINER || "pg-dev";
	if (!validContainer(container)) throw new Error("Docker 容器名称无效");
	const dir = resolve(
		root,
		get("dir") || env.CLOUDSTORAGE_BACKUP_DIR || ".backups/db",
	);
	try {
		const url = new URL(env.DATABASE_URL ?? "");
		const database = decodeURIComponent(url.pathname.slice(1));
		const host = url.hostname.replace(/^\[|\]$/g, "");
		const user = decodeURIComponent(url.username);
		if (
			!["postgres:", "postgresql:"].includes(url.protocol) ||
			!user ||
			!host ||
			!database ||
			/[=/\\]/.test(database) ||
			Array.from(database).some((char) => char.charCodeAt(0) < 32)
		)
			throw new Error();
		return {
			dir,
			timeoutMs,
			container,
			database,
			host,
			port: Number(url.port || 5432),
			user,
			password: decodeURIComponent(url.password),
			sslmode: url.searchParams.get("sslmode"),
		};
	} catch {
		throw new Error(
			"请在环境变量或根 .env 配置有效的 PostgreSQL DATABASE_URL（含用户名、主机和库名）",
		);
	}
}
type Config = ReturnType<typeof databaseConfig>;
type Driver = "native" | "docker";
/** 自动模式优先使用本机客户端，远程库禁止回退到本机 Docker。 */
export async function detectDriver(
	config: Config,
	requested = "auto",
	restoring = false,
): Promise<Driver> {
	const programs = restoring ? ["pg_restore"] : ["pg_dump", "pg_restore"];
	async function probe(command: string, args: string[]) {
		const result = await runCommand(command, args, {
			mode: "capture",
			timeoutMs: 8000,
		}).catch(() => null);
		return result?.code === 0 ? result.stdout.trim() : null;
	}
	if (requested !== "docker") {
		const checks = await Promise.all(
			programs.map((cmd) => probe(cmd, ["--version"])),
		);
		if (checks.every((value) => value !== null)) return "native";
		if (requested === "native")
			throw new Error(
				`请安装 PostgreSQL 客户端并将 ${programs.join("、")} 加入 PATH`,
			);
	}
	if (!["localhost", "127.0.0.1", "::1"].includes(config.host.toLowerCase()))
		throw new Error(
			"远程数据库请安装原生 PostgreSQL 客户端，禁止回退到本地容器",
		);
	if (
		(await probe("docker", [
			"inspect",
			"--format",
			"{{.State.Running}}",
			config.container,
		])) !== "true"
	)
		throw new Error(
			`请安装原生 PostgreSQL 客户端或启动 Docker 容器 ${config.container}`,
		);
	for (const cmd of programs)
		if (
			(await probe("docker", ["exec", config.container, cmd, "--version"])) ===
			null
		)
			throw new Error(`容器中缺少 ${cmd}`);
	return "docker";
}

/** 对外输出只使用允许公开的实例字段。 */
export function summary(config: Config, driver: Driver) {
	const { database, host, port, container } = config;
	return {
		database,
		host,
		port,
		driver,
		...(driver === "docker" ? { dockerContainer: container } : {}),
	};
}

/** 只通过环境变量传递密码。恢复等待数据库锁的时间独立于进程总超时。 */
function buildPgEnv(config: Config, restoring: boolean): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PGPASSWORD: config.password,
	};
	delete env.DATABASE_URL;
	if (config.sslmode) env.PGSSLMODE = config.sslmode;
	if (restoring) env.PGOPTIONS = "-c lock_timeout=15s";
	return env;
}

function connectionArgs(config: Config, driver: Driver) {
	return [
		"--no-owner",
		"--no-privileges",
		"--no-password",
		...(driver === "native"
			? ["-h", config.host, "-p", String(config.port)]
			: []),
		"-U",
		config.user,
		"-d",
		config.database,
	];
}

type PgInvocation = {
	program: "pg_dump" | "pg_restore";
	args: string[];
	stdin?: number;
	stdout?: number;
	onOutput?: (chunk: Buffer) => void;
	restoring?: boolean;
};

/** 归档用文件描述符直传。仅捕获诊断尾部，超时终止客户端并等待文件句柄释放。 */
async function runPgTool(
	config: Config,
	driver: Driver,
	invocation: PgInvocation,
) {
	const {
		program,
		args,
		stdin,
		stdout,
		onOutput,
		restoring = false,
	} = invocation;
	const docker = driver === "docker";
	const dockerArgs = [
		"exec",
		"-i",
		"-e",
		"PGPASSWORD",
		...(restoring ? ["-e", "PGOPTIONS"] : []),
		config.container,
		program,
		...args,
	];
	const child = spawn(docker ? "docker" : program, docker ? dockerArgs : args, {
		env: buildPgEnv(config, restoring),
		windowsHide: true,
		shell: false,
		stdio: [
			stdin ?? "ignore",
			stdout ?? (onOutput ? "pipe" : "ignore"),
			"pipe",
		],
	});
	if (onOutput) child.stdout?.on("data", onOutput);
	let stderr = "";
	child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
		stderr = (stderr + chunk).slice(-8192);
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, config.timeoutMs);
	try {
		const code = await new Promise<number | null>((done) => {
			child.once("error", () => done(null));
			child.once("close", done);
		});
		if (code === 0 && !timedOut) return;
		const label = onOutput ? "pg_restore --list 归档校验" : program;
		const reason = timedOut ? `超时（${config.timeoutMs}ms）` : "执行失败";
		const hint =
			restoring ||
			timedOut ||
			/lock timeout|connection.*timed out|锁超时/i.test(stderr)
				? "请停止 API 和 Worker，排查持锁事务与数据库连接"
				: "请检查连接、权限与客户端版本";
		const detail = redactDiagnostic(stderr, [config.password])
			.trim()
			.replace(/\s+/g, " ")
			.slice(-1024);
		throw new Error(`${label}${reason}，${hint}${detail ? `。${detail}` : ""}`);
	} finally {
		clearTimeout(timer);
	}
}

async function runPgDump(config: Config, driver: Driver, path: string) {
	const file = await open(path, "wx", 0o600);
	try {
		await runPgTool(config, driver, {
			program: "pg_dump",
			args: ["-Fc", ...connectionArgs(config, driver)],
			stdout: file.fd,
		});
		await file.sync();
	} finally {
		await file.close();
	}
}

/** 逐行统计归档目录条目，避免在内存中保留完整目录。 */
async function listArchiveToc(config: Config, driver: Driver, path: string) {
	const file = await open(path, "r");
	let entries = 0;
	const lines = createLineSplitter((line) => {
		if (/^\s*\d+;/.test(line)) entries++;
	});
	try {
		await runPgTool(config, driver, {
			program: "pg_restore",
			args: ["--list"],
			stdin: file.fd,
			onOutput: (chunk) => lines.push(chunk),
		});
		lines.flush();
		return entries;
	} finally {
		await file.close();
	}
}

/** 调用方确认目标并校验归档后，在单一事务内恢复。 */
export async function runPgRestore(
	config: Config,
	driver: Driver,
	path: string,
) {
	const file = await open(path, "r");
	try {
		await runPgTool(config, driver, {
			program: "pg_restore",
			args: [
				"--clean",
				"--if-exists",
				"--exit-on-error",
				"--single-transaction",
				...connectionArgs(config, driver),
			],
			stdin: file.fd,
			restoring: true,
		});
	} finally {
		await file.close();
	}
}

/** 流式计算 SHA256，避免读取完整归档到内存。 */
export async function hashFile(path: string) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

/** 生成 UTC 归档路径，并移除标签中的路径分隔符。 */
export function backupPath(config: Config, label: string, now: Date) {
	const stamp = now
		.toISOString()
		.slice(0, 19)
		.replaceAll(/[-:]/g, "")
		.replace("T", "-");
	const clean = (part: string) =>
		part.replace(/[^\p{L}\p{N}_.-]+/gu, "_").slice(0, 65);
	const safeLabel = clean(label);
	return {
		file: resolve(
			config.dir,
			`${clean(config.database)}-${stamp}-${safeLabel}.dump`,
		),
		label: safeLabel,
		createdAt: now.toISOString(),
	};
}

async function archives(dir: string) {
	if (!existsSync(dir)) return [];
	const files = (await readdir(dir, { withFileTypes: true })).filter(
		(entry) => entry.isFile() && entry.name.endsWith(".dump"),
	);
	return (
		await Promise.all(
			files.map(async (entry) => {
				const file = resolve(dir, entry.name);
				return { file, time: (await stat(file)).mtimeMs };
			}),
		)
	).sort((a, b) => b.time - a.time || b.file.localeCompare(a.file));
}

/** 在临时文件中完成导出和校验后再发布归档及配套清单。 */
export async function createBackup(
	config: Config,
	driver: Driver,
	plan: ReturnType<typeof backupPath>,
	git: Awaited<ReturnType<typeof gitInfo>>,
	verify: boolean,
) {
	const { file } = plan;
	await mkdir(config.dir, { recursive: true, mode: 0o700 });
	if (existsSync(file) || existsSync(`${file}.json`))
		throw new Error("同名备份已存在，请更换标签或稍后重试");
	// 先独占创建，避免失败清理误删另一个进程的同名备份。
	const temp = `${file}.${crypto.randomUUID()}.partial`;
	let published = false;
	try {
		await runPgDump(config, driver, temp);
		const sizeBytes = (await stat(temp)).size;
		if (!sizeBytes) throw new Error("备份为空");
		const tocEntries = verify
			? await listArchiveToc(config, driver, temp)
			: null;
		const manifest = {
			schemaVersion: 1,
			...plan,
			...summary(config, driver),
			sizeBytes,
			sha256: await hashFile(temp),
			...git,
			verified: verify,
			tocEntries,
		};
		await link(temp, file);
		published = true;
		await writeFile(`${file}.json`, `${JSON.stringify(manifest, null, 2)}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		return manifest;
	} catch (error) {
		if (published) await unlink(file);
		throw error;
	} finally {
		await unlink(temp).catch(() => {});
	}
}

type Manifest = Record<string, unknown>;

async function readManifest(file: string): Promise<Manifest | null> {
	try {
		const data: unknown = JSON.parse(await readFile(`${file}.json`, "utf8"));
		return data && typeof data === "object" ? (data as Manifest) : null;
	} catch {
		return null;
	}
}

/** 按实例和文件名识别归档。备份和恢复允许使用不同的 PostgreSQL 客户端。 */
async function matchesInstance(config: Config, file: string) {
	const meta = await readManifest(file);
	return (
		meta?.schemaVersion === 1 &&
		meta.database === config.database &&
		meta.host === config.host &&
		meta.port === config.port &&
		typeof meta.file === "string" &&
		basename(meta.file) === basename(file)
	);
}

/** 任务单可忽略其他来源。恢复遇到更新的未知来源时，须由操作者显式选定文件。 */
export async function latestArchive(config: Config, forRestore = false) {
	const files = await archives(config.dir);
	for (const { file, time } of files) {
		if (!(await matchesInstance(config, file))) continue;
		if (forRestore && files[0] && files[0].time > time)
			throw new Error(
				"存在更新的异库或无有效清单的归档，请核对来源后使用 --file <路径> 指定归档",
			);
		return file;
	}
	if (forRestore)
		throw new Error(
			"未找到匹配当前实例清单的归档，请核对来源后使用 --file <路径> 指定归档",
		);
	return undefined;
}

/** 只轮转当前实例由本工具生成的备份，保留手工导入和其他数据库的归档。 */
export async function rotate(config: Config, current: string, keep: number) {
	if (!keep) return;
	const files = await archives(config.dir);
	let count = 1;
	for (const { file } of files) {
		if (file === current || !(await matchesInstance(config, file))) continue;
		if (count++ >= keep) {
			await unlink(file);
			await unlink(`${file}.json`);
		}
	}
}

/** 即使跳过哈希校验也展示来源，缺失清单时不以目标信息冒充来源。 */
export async function checkArchive(
	config: Config,
	driver: Driver,
	file: string,
	skipHash: boolean,
) {
	const sizeBytes = (await stat(file).catch(() => null))?.size;
	if (!sizeBytes) throw new Error("归档不存在或为空");
	const hashChecked = !skipHash && existsSync(`${file}.json`);
	const meta = await readManifest(file);
	if (hashChecked && meta?.sha256 !== (await hashFile(file)))
		throw new Error("SHA256 校验失败，请检查备份与清单");
	const field = (value: unknown) =>
		typeof value === "string"
			? redactDiagnostic(value, [config.password]).slice(0, 256)
			: null;
	const tocEntries = await listArchiveToc(config, driver, file);
	return {
		file,
		sizeBytes,
		hashChecked,
		sourceDatabase: field(meta?.database),
		sourceHost: field(meta?.host),
		sourcePort: typeof meta?.port === "number" ? meta.port : null,
		sourceLabel: field(meta?.label),
		createdAt: field(meta?.createdAt),
		tocEntries,
		verified: true,
		...summary(config, driver),
	};
}

/** 生成带明确归档路径的恢复命令，按当前平台转义。 */
export function restoreCommand(
	file: string,
	driver?: Driver,
	container?: string,
	skip = false,
) {
	const quote = (value: string) =>
		"'" +
		value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") +
		"'";
	return (
		"bun run db:restore -- --file " +
		quote(file) +
		(driver ? ` --driver ${driver}` : "") +
		(container ? ` --docker-container ${quote(container)}` : "") +
		(skip ? " --skip-hash-check" : "") +
		" --yes"
	);
}
