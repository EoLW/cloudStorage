import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
	buildChildEnv,
	buildNextLaunchConfig,
	hasPositionalDirectoryArg,
	isDirectCliInvocation,
	resolveApiInternalUrlForChild,
	resolveApiPort,
	resolveWebPort,
	webAppDir,
} from "../scripts/run-next.mjs";

const PORT_DEFAULT_PLACEHOLDER = ["$", "{PORT:-3000}"].join("");
const PORT_SIMPLE_PLACEHOLDER = ["$", "{PORT}"].join("");

describe("run-next launcher env & port resolution", () => {
	const tempDirs: string[] = [];

	async function writeTempEnvFile(content: string): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), "cloudstorage-run-next-"));
		tempDirs.push(dir);
		const envPath = join(dir, ".env");
		await writeFile(envPath, content, "utf8");
		return envPath;
	}

	afterEach(async () => {
		await Promise.all(
			tempDirs
				.splice(0)
				.map((dir) => rm(dir, { recursive: true, force: true })),
		);
	});

	it("resolves CLOUDSTORAGE_API_PORT and API_INTERNAL_URL from PORT when API_INTERNAL_URL is unset or empty", async () => {
		const missingEnvPath = join(tmpdir(), "nonexistent-cloudstorage-env");

		const unsetEnv = buildChildEnv(
			{ PORT: "54364", WEB_PORT: "54365" },
			missingEnvPath,
		);
		expect(unsetEnv.CLOUDSTORAGE_API_PORT).toBe("54364");
		expect(unsetEnv.API_INTERNAL_URL).toBe("http://127.0.0.1:54364");

		const emptyEnv = buildChildEnv(
			{ PORT: "54364", WEB_PORT: "54365", API_INTERNAL_URL: "" },
			missingEnvPath,
		);
		expect(emptyEnv.CLOUDSTORAGE_API_PORT).toBe("54364");
		expect(emptyEnv.API_INTERNAL_URL).toBe("http://127.0.0.1:54364");

		const commentedFilePath = await writeTempEnvFile(
			[
				"PORT=54364",
				"WEB_PORT=54365",
				`# API_INTERNAL_URL="http://127.0.0.1:${PORT_DEFAULT_PLACEHOLDER}"`,
			].join("\n"),
		);
		const fromCommentedEnv = buildChildEnv({}, commentedFilePath);
		expect(fromCommentedEnv.CLOUDSTORAGE_API_PORT).toBe("54364");
		expect(fromCommentedEnv.API_INTERNAL_URL).toBe("http://127.0.0.1:54364");

		const emptyInEnvOverridesFilePath = await writeTempEnvFile(
			'API_INTERNAL_URL="http://10.0.0.9:4200"\n',
		);
		const explicitEmpty = buildChildEnv(
			{ PORT: "54364", WEB_PORT: "54365", API_INTERNAL_URL: "   " },
			emptyInEnvOverridesFilePath,
		);
		expect(explicitEmpty.CLOUDSTORAGE_API_PORT).toBe("54364");
		expect(explicitEmpty.API_INTERNAL_URL).toBe("http://127.0.0.1:54364");
	});

	it("expands PORT placeholders using apiPort rather than WEB_PORT", async () => {
		const missingEnvPath = join(tmpdir(), "nonexistent-cloudstorage-env");

		const fromEnvDefault = buildChildEnv(
			{
				PORT: "54364",
				WEB_PORT: "54365",
				API_INTERNAL_URL: `http://127.0.0.1:${PORT_DEFAULT_PLACEHOLDER}`,
			},
			missingEnvPath,
		);
		expect(fromEnvDefault.API_INTERNAL_URL).toBe("http://127.0.0.1:54364");

		const fromEnvSimple = resolveApiInternalUrlForChild(
			{
				PORT: "54364",
				WEB_PORT: "54365",
				API_INTERNAL_URL: `http://127.0.0.1:${PORT_SIMPLE_PLACEHOLDER}`,
			},
			missingEnvPath,
		);
		expect(fromEnvSimple).toBe("http://127.0.0.1:54364");

		const fileTemplatePath = await writeTempEnvFile(
			[
				"PORT=54364",
				"WEB_PORT=54365",
				`API_INTERNAL_URL="http://127.0.0.1:${PORT_DEFAULT_PLACEHOLDER}"`,
			].join("\n"),
		);
		const fromFile = buildChildEnv({}, fileTemplatePath);
		expect(fromFile.CLOUDSTORAGE_API_PORT).toBe("54364");
		expect(fromFile.API_INTERNAL_URL).toBe("http://127.0.0.1:54364");
	});

	it("preserves explicit API_INTERNAL_URL untouched", async () => {
		const missingEnvPath = join(tmpdir(), "nonexistent-cloudstorage-env");
		const explicit = buildChildEnv(
			{
				PORT: "54364",
				WEB_PORT: "54365",
				API_INTERNAL_URL: "http://10.0.0.2:4100",
			},
			missingEnvPath,
		);
		expect(explicit.CLOUDSTORAGE_API_PORT).toBe("54364");
		expect(explicit.API_INTERNAL_URL).toBe("http://10.0.0.2:4100");

		const fileExplicitPath = await writeTempEnvFile(
			'API_INTERNAL_URL="http://10.0.0.2:4100"\n',
		);
		const fromFile = buildChildEnv({ PORT: "54364" }, fileExplicitPath);
		expect(fromFile.API_INTERNAL_URL).toBe("http://10.0.0.2:4100");
	});

	it("validates WEB_PORT and PORT values", () => {
		const missingEnvPath = join(tmpdir(), "nonexistent-cloudstorage-env");
		expect(resolveWebPort({}, missingEnvPath)).toBe("3001");
		expect(resolveApiPort({}, missingEnvPath)).toBe("3000");

		expect(() => resolveWebPort({ WEB_PORT: "0" }, missingEnvPath)).toThrow();
		expect(() =>
			resolveWebPort({ WEB_PORT: "65536" }, missingEnvPath),
		).toThrow();
		expect(() => resolveWebPort({ WEB_PORT: "abc" }, missingEnvPath)).toThrow();
		expect(() => resolveApiPort({ PORT: "abc" }, missingEnvPath)).toThrow();
	});

	it("selects spawnCwd as webAppDir unless a positional directory argument is passed", () => {
		const missingEnvPath = join(tmpdir(), "nonexistent-cloudstorage-env");
		const repoRoot = resolve(webAppDir, "../..");

		const fromRootDefault = buildNextLaunchConfig({
			argv: ["node", "apps/web/scripts/run-next.mjs", "start"],
			env: { PORT: "54364", WEB_PORT: "54365" },
			cwd: repoRoot,
			envFilePath: missingEnvPath,
		});
		expect(fromRootDefault.spawnCwd).toBe(webAppDir);
		expect(fromRootDefault.nextArgs).toEqual(["start", "--port", "54365"]);
		expect(fromRootDefault.childEnv.CLOUDSTORAGE_API_PORT).toBe("54364");
		expect(fromRootDefault.childEnv.API_INTERNAL_URL).toBe(
			"http://127.0.0.1:54364",
		);

		const withValueFlags = buildNextLaunchConfig({
			argv: [
				"node",
				"apps/web/scripts/run-next.mjs",
				"start",
				"--port",
				"54299",
				"-H",
				"127.0.0.1",
			],
			env: { PORT: "54364", WEB_PORT: "invalid" },
			cwd: repoRoot,
			envFilePath: missingEnvPath,
		});
		expect(withValueFlags.spawnCwd).toBe(webAppDir);
		expect(withValueFlags.nextArgs).toEqual([
			"start",
			"--port",
			"54299",
			"-H",
			"127.0.0.1",
		]);

		const withPositionalDir = buildNextLaunchConfig({
			argv: ["node", "apps/web/scripts/run-next.mjs", "start", "apps/web"],
			env: { PORT: "54364", WEB_PORT: "54365" },
			cwd: repoRoot,
			envFilePath: missingEnvPath,
		});
		expect(withPositionalDir.spawnCwd).toBe(repoRoot);
		expect(hasPositionalDirectoryArg(["--hostname", "0.0.0.0"])).toBe(false);
		expect(
			hasPositionalDirectoryArg(["--hostname", "0.0.0.0", "apps/web"]),
		).toBe(true);
	});

	it("recognizes direct execution and PM2 ProcessContainerFork dynamic import via pm_exec_path", () => {
		const scriptPath = resolve(webAppDir, "scripts/run-next.mjs");
		const scriptUrl = pathToFileURL(scriptPath).href;

		expect(
			isDirectCliInvocation({
				isMain: true,
				metaUrl: scriptUrl,
				argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
				pmExecPath: undefined,
			}),
		).toBe(true);

		expect(
			isDirectCliInvocation({
				isMain: false,
				metaUrl: scriptUrl,
				argv1: scriptPath,
				pmExecPath: undefined,
			}),
		).toBe(true);

		expect(
			isDirectCliInvocation({
				isMain: false,
				metaUrl: scriptUrl,
				argv1: "/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js",
				pmExecPath: scriptPath,
			}),
		).toBe(true);

		expect(
			isDirectCliInvocation({
				isMain: false,
				metaUrl: scriptUrl,
				argv1: "/path/to/vitest/worker.js",
				pmExecPath: undefined,
			}),
		).toBe(false);
	});
});
