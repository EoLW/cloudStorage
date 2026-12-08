import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { isWorkerEntrypoint } from "../src/worker";

interface Pm2AppConfig {
	name: string;
	script: string;
	args?: string | string[];
	cwd: string;
	exec_mode: string;
	instances: number;
	autorestart: boolean;
	watch: boolean;
	out_file: string;
	error_file: string;
	merge_logs: boolean;
	time: boolean;
	env: Record<string, string | undefined>;
}

interface Pm2EcosystemConfig {
	apps: Pm2AppConfig[];
}

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ECOSYSTEM_PATH = resolve(REPO_ROOT, "ecosystem.config.cjs");
const LOGS_DIR = resolve(REPO_ROOT, "logs");

const FORBIDDEN_ENV_KEYS = [
	"PORT",
	"WEB_PORT",
	"API_URL",
	"API_INTERNAL_URL",
	"CORS_ORIGIN",
	"COOKIE_SECURE",
	"STORAGE_ROOT",
	"DATABASE_URL",
	"REDIS_URL",
	"BETTER_AUTH_SECRET",
	"STORAGE_ENCRYPTION_KEY",
	"APP_URL",
	"BETTER_AUTH_URL",
	"NEXT_PUBLIC_SERVER_URL",
] as const;

const require = createRequire(import.meta.url);

function loadEcosystemConfig(): Pm2EcosystemConfig {
	delete require.cache[require.resolve(ECOSYSTEM_PATH)];
	return require(ECOSYSTEM_PATH) as Pm2EcosystemConfig;
}

function normalizeArgs(args: string | string[] | undefined): string[] {
	if (args === undefined) {
		return [];
	}
	if (Array.isArray(args)) {
		return args;
	}
	return args
		.trim()
		.split(/\s+/)
		.filter((part) => part.length > 0);
}

describe("PM2 ecosystem.config.cjs contract", () => {
	it("defines exactly 3 single-instance fork processes with repo root cwd", () => {
		expect(existsSync(ECOSYSTEM_PATH)).toBe(true);
		const config = loadEcosystemConfig();

		expect(Array.isArray(config.apps)).toBe(true);
		expect(config.apps).toHaveLength(3);

		const names = config.apps.map((app) => app.name);
		expect(names).toEqual([
			"cloudstorage-server",
			"cloudstorage-worker",
			"cloudstorage-web",
		]);

		for (const app of config.apps) {
			expect(app.exec_mode).toBe("fork");
			expect(app.instances).toBe(1);
			expect(app.cwd).toBe(REPO_ROOT);
			expect(app.autorestart).toBe(true);
			expect(app.watch).toBe(false);
			expect(app.merge_logs).toBe(true);
			expect(app.time).toBe(true);
		}
	});

	it("points each process to the exact runtime entrypoint and matches tsdown build targets", () => {
		const config = loadEcosystemConfig();
		const byName = new Map(config.apps.map((app) => [app.name, app]));

		const server = byName.get("cloudstorage-server");
		const worker = byName.get("cloudstorage-worker");
		const web = byName.get("cloudstorage-web");

		expect(server).toBeDefined();
		expect(worker).toBeDefined();
		expect(web).toBeDefined();

		const expectedServerScript = resolve(
			REPO_ROOT,
			"apps/server/dist/index.mjs",
		);
		const expectedWorkerScript = resolve(
			REPO_ROOT,
			"apps/server/dist/worker.mjs",
		);
		const expectedWebScript = resolve(
			REPO_ROOT,
			"apps/web/scripts/run-next.mjs",
		);

		expect(server?.script).toBe(expectedServerScript);
		expect(worker?.script).toBe(expectedWorkerScript);
		expect(web?.script).toBe(expectedWebScript);
		expect(existsSync(expectedWebScript)).toBe(true);

		const webArgs = normalizeArgs(web?.args);
		expect(webArgs).toEqual(["start"]);

		const tsdownConfig = readFileSync(
			resolve(REPO_ROOT, "apps/server/tsdown.config.ts"),
			"utf8",
		);
		expect(tsdownConfig).toContain('index: "./src/index.ts"');
		expect(tsdownConfig).toContain('worker: "./src/worker.ts"');
		expect(tsdownConfig).toContain('format: "esm"');
		expect(tsdownConfig).toContain('outDir: "./dist"');

		if (existsSync(expectedServerScript)) {
			expect(existsSync(expectedWorkerScript)).toBe(true);
		}
	});

	it("routes out_file and error_file to distinct files inside <repoRoot>/logs", () => {
		const config = loadEcosystemConfig();
		const seenPaths = new Set<string>();

		for (const app of config.apps) {
			for (const logPath of [app.out_file, app.error_file]) {
				const resolved = resolve(logPath);
				expect(dirname(resolved)).toBe(LOGS_DIR);
				expect(relative(LOGS_DIR, resolved).startsWith("..")).toBe(false);
				expect(seenPaths.has(resolved)).toBe(false);
				seenPaths.add(resolved);
			}

			expect(resolve(app.out_file)).toBe(
				resolve(LOGS_DIR, `${app.name}-out.log`),
			);
			expect(resolve(app.error_file)).toBe(
				resolve(LOGS_DIR, `${app.name}-error.log`),
			);
		}

		expect(seenPaths.size).toBe(6);
	});

	it("only injects NODE_ENV=production without overriding root .env or setting removed legacy variables", () => {
		const config = loadEcosystemConfig();

		for (const app of config.apps) {
			expect(app.env).toEqual({ NODE_ENV: "production" });
			expect(Object.keys(app.env)).toEqual(["NODE_ENV"]);

			for (const forbiddenKey of FORBIDDEN_ENV_KEYS) {
				expect(app.env[forbiddenKey]).toBeUndefined();
			}
		}
	});

	it("verifies install.lock and logs/ are ignored by git", () => {
		const targets = [
			"install.lock",
			"logs/",
			"logs/cloudstorage-server-out.log",
		];

		for (const target of targets) {
			const quietResult = spawnSync("git", ["check-ignore", "-q", target], {
				cwd: REPO_ROOT,
				encoding: "utf8",
			});
			expect(quietResult.status).toBe(0);
		}

		const verboseResult = spawnSync("git", ["check-ignore", "-v", ...targets], {
			cwd: REPO_ROOT,
			encoding: "utf8",
		});
		expect(verboseResult.status).toBe(0);
		expect(verboseResult.stdout).toContain("install.lock");
		expect(verboseResult.stdout).toContain("logs/");
		expect(verboseResult.stdout).toContain("logs/cloudstorage-server-out.log");
	});

	it("starts worker entrypoint under direct run or PM2 ProcessContainerFork dynamic import", () => {
		const workerScript = resolve(REPO_ROOT, "apps/server/dist/worker.mjs");
		const workerUrl = pathToFileURL(workerScript).href;

		expect(
			isWorkerEntrypoint({
				isMain: true,
				metaUrl: workerUrl,
				argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
				pmExecPath: undefined,
			}),
		).toBe(true);

		expect(
			isWorkerEntrypoint({
				isMain: false,
				metaUrl: workerUrl,
				argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
				pmExecPath: workerScript,
			}),
		).toBe(true);

		expect(
			isWorkerEntrypoint({
				isMain: false,
				metaUrl: workerUrl,
				argv1: "/path/to/vitest/worker.js",
				pmExecPath: undefined,
			}),
		).toBe(false);
	});
});
