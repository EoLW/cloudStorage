import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_API_PORT = "3000";
const DEFAULT_WEB_PORT = "3001";
const scriptDir =
	import.meta.dirname ?? dirname(fileURLToPath(import.meta.url));
export const webAppDir = resolve(scriptDir, "..");
export const rootEnvPath = resolve(scriptDir, "../../../.env");

const NEXT_VALUE_OPTIONS = new Set([
	"-p",
	"--port",
	"-H",
	"--hostname",
	"--keepAliveTimeout",
	"--experimental-https-key",
	"--experimental-https-cert",
	"--experimental-https-ca",
	"--experimental-upload-trace",
	"--internal-trace",
]);

/**
 * @param {string} filePath
 * @param {string} key
 */
export function readEnvValueFromFile(filePath, key) {
	if (!existsSync(filePath)) {
		return undefined;
	}
	const content = readFileSync(filePath, "utf8");
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) {
			continue;
		}
		const normalized = line.startsWith("export ")
			? line.slice("export ".length).trimStart()
			: line;
		const eqIndex = normalized.indexOf("=");
		if (eqIndex <= 0) {
			continue;
		}
		const candidateKey = normalized.slice(0, eqIndex).trim();
		if (candidateKey !== key) {
			continue;
		}
		let rawValue = normalized.slice(eqIndex + 1).trim();
		if (
			(rawValue.startsWith('"') && rawValue.endsWith('"')) ||
			(rawValue.startsWith("'") && rawValue.endsWith("'"))
		) {
			rawValue = rawValue.slice(1, -1);
		} else {
			const commentIndex = rawValue.indexOf(" #");
			if (commentIndex >= 0) {
				rawValue = rawValue.slice(0, commentIndex).trimEnd();
			}
		}
		return rawValue.trim();
	}
	return undefined;
}

function validatePort(port, label) {
	if (!/^\d+$/.test(port)) {
		throw new Error(`无效的 ${label} 值: ${port}`);
	}
	const numericPort = Number.parseInt(port, 10);
	if (numericPort < 1 || numericPort > 65535) {
		throw new Error(`${label} 超出有效端口范围 (1-65535): ${port}`);
	}
	return String(numericPort);
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [envFilePath]
 */
export function resolveWebPort(env = process.env, envFilePath = rootEnvPath) {
	const fromEnv = env.WEB_PORT?.trim();
	const fromFile = fromEnv
		? undefined
		: readEnvValueFromFile(envFilePath, "WEB_PORT");
	const port = fromEnv || fromFile || DEFAULT_WEB_PORT;
	return validatePort(port, "WEB_PORT");
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [envFilePath]
 */
export function resolveApiPort(env = process.env, envFilePath = rootEnvPath) {
	const fromEnv = env.PORT?.trim();
	const fromFile = fromEnv
		? undefined
		: readEnvValueFromFile(envFilePath, "PORT");
	const port = fromEnv || fromFile || DEFAULT_API_PORT;
	return validatePort(port, "PORT");
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [envFilePath]
 * @param {string} [apiPort]
 */
export function resolveApiInternalUrlForChild(
	env = process.env,
	envFilePath = rootEnvPath,
	apiPort = resolveApiPort(env, envFilePath),
) {
	const hasEnvInternal =
		Object.hasOwn(env, "API_INTERNAL_URL") &&
		env.API_INTERNAL_URL !== undefined;
	const configuredInternal = hasEnvInternal
		? String(env.API_INTERNAL_URL).trim()
		: (readEnvValueFromFile(envFilePath, "API_INTERNAL_URL") ?? "");

	if (!configuredInternal) {
		return `http://127.0.0.1:${apiPort}`;
	}

	if (/\$\{PORT(?::-[^}]*)?\}/.test(configuredInternal)) {
		return configuredInternal.replace(/\$\{PORT(?::-[^}]*)?\}/g, apiPort);
	}

	return configuredInternal;
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [envFilePath]
 */
export function buildChildEnv(env = process.env, envFilePath = rootEnvPath) {
	const apiPort = resolveApiPort(env, envFilePath);
	const resolvedInternal = resolveApiInternalUrlForChild(
		env,
		envFilePath,
		apiPort,
	);
	return {
		...env,
		CLOUDSTORAGE_API_PORT: apiPort,
		API_INTERNAL_URL: resolvedInternal,
	};
}

/**
 * @param {string[]} args
 */
export function hasExplicitPortArg(args) {
	for (const arg of args) {
		if (
			arg === "-p" ||
			arg === "--port" ||
			arg.startsWith("--port=") ||
			/^-p\d+$/.test(arg)
		) {
			return true;
		}
	}
	return false;
}

/**
 * @param {string[]} args
 */
export function hasPositionalDirectoryArg(args) {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "--") {
			return i + 1 < args.length;
		}
		if (arg.startsWith("-")) {
			if (!arg.includes("=") && NEXT_VALUE_OPTIONS.has(arg)) {
				i += 1;
			}
			continue;
		}
		return true;
	}
	return false;
}

/**
 * @param {{
 *   argv?: string[];
 *   env?: Record<string, string | undefined>;
 *   cwd?: string;
 *   envFilePath?: string;
 *   appDir?: string;
 * }} [options]
 */
export function buildNextLaunchConfig({
	argv = process.argv,
	env = process.env,
	cwd = process.cwd(),
	envFilePath = rootEnvPath,
	appDir = webAppDir,
} = {}) {
	const [, , command = "start", ...cliArgs] = argv;
	const nextArgs = [command, ...cliArgs];
	if (!hasExplicitPortArg(cliArgs)) {
		nextArgs.push("--port", resolveWebPort(env, envFilePath));
	}
	return {
		nextArgs,
		childEnv: buildChildEnv(env, envFilePath),
		spawnCwd: hasPositionalDirectoryArg(cliArgs) ? cwd : appDir,
	};
}

/**
 * @param {string} targetPath
 */
function toComparableFileUrl(targetPath) {
	let resolvedPath = resolve(targetPath);
	try {
		resolvedPath = realpathSync(resolvedPath);
	} catch {
		// 测试或未落盘路径回退使用 resolve 结果
	}
	const href = pathToFileURL(resolvedPath).href;
	return process.platform === "win32" ? href.toLowerCase() : href;
}

/**
 * 判断是否作为 CLI 入口或 PM2 fork 容器主脚本执行
 * @param {{
 *   isMain?: boolean;
 *   metaUrl?: string;
 *   argv1?: string;
 *   pmExecPath?: string;
 * }} [options]
 */
export function isDirectCliInvocation({
	isMain = import.meta.main,
	metaUrl = import.meta.url,
	argv1 = process.argv[1],
	pmExecPath = process.env.pm_exec_path,
} = {}) {
	if (isMain) {
		return true;
	}
	const modulePath = metaUrl.startsWith("file://")
		? fileURLToPath(metaUrl)
		: resolve(metaUrl);
	const targetUrl = toComparableFileUrl(modulePath);
	if (argv1 && toComparableFileUrl(argv1) === targetUrl) {
		return true;
	}
	// PM2 fork 模式通过 ProcessContainerFork.js 动态 import() 目标脚本，argv[1] 为 PM2 容器而非脚本本身
	if (pmExecPath && toComparableFileUrl(pmExecPath) === targetUrl) {
		return true;
	}
	return false;
}

if (isDirectCliInvocation()) {
	const { nextArgs, childEnv, spawnCwd } = buildNextLaunchConfig();
	const require = createRequire(import.meta.url);
	const nextBin = require.resolve("next/dist/bin/next");

	const child = spawn(process.execPath, [nextBin, ...nextArgs], {
		cwd: spawnCwd,
		stdio: "inherit",
		env: childEnv,
	});

	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () => {
			if (!child.killed) {
				child.kill(signal);
			}
		});
	}

	child.on("exit", (code, signal) => {
		if (signal) {
			process.kill(process.pid, signal);
			return;
		}
		process.exit(code ?? 0);
	});
}
