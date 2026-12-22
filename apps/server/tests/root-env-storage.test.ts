import { spawnSync } from "node:child_process";
import {
	copyFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { StorageConnectionRow } from "@cloudstorage/db";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadEnvFile, loadRootEnv, ROOT_ENV_PATH } from "../src/load-env";
import { createServices, resolveStorageRoot } from "../src/services";

// load-env 导入时会补齐根 .env 的值，先保存 Vitest 注入的连接串。
const databaseUrl = vi.hoisted(() => process.env.DATABASE_URL?.trim());

// createServices 会主动连接 Redis 并创建两个队列。这里只验证本地存储的装配。
vi.mock("ioredis", () => ({
	Redis: class {
		on() {}
		async connect() {}
		async quit() {}
	},
}));
vi.mock("bullmq", () => ({
	Queue: class {
		async close() {}
	},
}));

function createStorageTestServices(storageRoot: string) {
	if (!databaseUrl) throw new Error("缺少 Vitest 注入的测试库 DATABASE_URL");
	return createServices({
		NODE_ENV: "test",
		PORT: "3000",
		WEB_PORT: "3001",
		BETTER_AUTH_SECRET: "test-storage-root-auth-secret-0123456789",
		CORS_ORIGIN: "*",
		COOKIE_SECURE: "auto",
		API_URL: "",
		API_INTERNAL_URL: "http://127.0.0.1:3000",
		DATABASE_URL: databaseUrl,
		REDIS_URL: "redis://unused.invalid",
		STORAGE_ROOT: storageRoot,
		STORAGE_ENCRYPTION_KEY: "test-storage-root-encryption-key-0123456789",
	});
}

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const DEFAULT_STORAGE_ROOT = resolve(REPO_ROOT, "storage");
const LOAD_ENV_MODULE = resolve(import.meta.dirname, "../src/load-env.ts");

async function readStreamToString(
	stream: NodeJS.ReadableStream,
): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString("utf8");
}

describe("root .env loading & dynamic STORAGE_ROOT", () => {
	const tempDirs: string[] = [];

	async function makeTempDir(prefix: string): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		await Promise.all(
			tempDirs
				.splice(0)
				.map((dir) => rm(dir, { recursive: true, force: true })),
		);
	});

	describe("load-env.ts single root .env contract", () => {
		it("resolves ROOT_ENV_PATH to <repoRoot>/.env for both src and dist", () => {
			expect(ROOT_ENV_PATH).toBe(resolve(REPO_ROOT, ".env"));
			expect(resolve(REPO_ROOT, "apps/server/src", "../../../.env")).toBe(
				ROOT_ENV_PATH,
			);
			expect(resolve(REPO_ROOT, "apps/server/dist", "../../../.env")).toBe(
				ROOT_ENV_PATH,
			);
		});

		it("loads only <root>/.env and ignores legacy apps/server/.env", async () => {
			const tempRoot = await makeTempDir("cloudstorage-env-isolated-");
			await mkdir(join(tempRoot, "apps/server"), { recursive: true });
			await writeFile(
				join(tempRoot, ".env"),
				[
					"# 注释行应跳过",
					"",
					"ROOT_ONLY_KEY=root-value",
					'DOUBLE_QUOTED="hello world"',
					"SINGLE_QUOTED='single value'",
					"EMPTY_KEY=",
					"PRESET_KEY=from-file",
				].join("\n"),
				"utf8",
			);
			await writeFile(
				join(tempRoot, "apps/server/.env"),
				"LEGACY_SERVER_ONLY=should-not-load\nROOT_ONLY_KEY=legacy-override\n",
				"utf8",
			);

			const targetEnv: Record<string, string | undefined> = {
				PRESET_KEY: "from-process",
			};

			const loaded = loadRootEnv(tempRoot, targetEnv);
			expect(loaded).toBe(true);
			expect(targetEnv.ROOT_ONLY_KEY).toBe("root-value");
			expect(targetEnv.DOUBLE_QUOTED).toBe("hello world");
			expect(targetEnv.SINGLE_QUOTED).toBe("single value");
			expect(targetEnv.EMPTY_KEY).toBe("");
			expect(targetEnv.PRESET_KEY).toBe("from-process");
			expect(targetEnv.LEGACY_SERVER_ONLY).toBeUndefined();
		});

		it("returns false without throwing when .env file is missing", async () => {
			const tempRoot = await makeTempDir("cloudstorage-env-missing-");
			const targetEnv: Record<string, string | undefined> = {};

			expect(loadRootEnv(tempRoot, targetEnv)).toBe(false);
			expect(loadEnvFile(join(tempRoot, "nonexistent.env"), targetEnv)).toBe(
				false,
			);
			expect(targetEnv).toEqual({});
		});

		it("auto-loads <repoRoot>/.env even when subprocess cwd is outside repo root", async () => {
			const tempRoot = await makeTempDir("cloudstorage-env-root-");
			const src = join(tempRoot, "apps/server/src");
			await mkdir(src, { recursive: true });
			const loader = join(src, "load-env.ts");
			await copyFile(LOAD_ENV_MODULE, loader);
			await writeFile(join(tempRoot, ".env"), "ROOT_ENV_FIXTURE=from-root\n");
			const outsideCwd = await makeTempDir("cloudstorage-env-cwd-");
			const childEnv = { ...process.env };
			delete childEnv.ROOT_ENV_FIXTURE;

			const script = `import ${JSON.stringify(pathToFileURL(loader).href)}; console.log(process.env.ROOT_ENV_FIXTURE);`;
			const result = spawnSync("bun", ["-e", script], {
				cwd: outsideCwd,
				env: childEnv,
				encoding: "utf8",
			});

			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trim()).toBe("from-root");
		});
	});

	describe("resolveStorageRoot", () => {
		it("falls back to <repoRoot>/storage when undefined, null, empty, or whitespace", () => {
			expect(resolveStorageRoot({})).toBe(DEFAULT_STORAGE_ROOT);
			expect(resolveStorageRoot({ STORAGE_ROOT: undefined })).toBe(
				DEFAULT_STORAGE_ROOT,
			);
			expect(resolveStorageRoot({ STORAGE_ROOT: null })).toBe(
				DEFAULT_STORAGE_ROOT,
			);
			expect(resolveStorageRoot({ STORAGE_ROOT: "" })).toBe(
				DEFAULT_STORAGE_ROOT,
			);
			expect(resolveStorageRoot({ STORAGE_ROOT: "  \t\n " })).toBe(
				DEFAULT_STORAGE_ROOT,
			);
		});

		it("resolves relative and trimmed custom STORAGE_ROOT paths", async () => {
			expect(
				resolveStorageRoot({ STORAGE_ROOT: "./custom-data/storage" }),
			).toBe(resolve("./custom-data/storage"));

			const customDir = await makeTempDir("cloudstorage-storage-root-");
			expect(resolveStorageRoot({ STORAGE_ROOT: `  ${customDir}  ` })).toBe(
				resolve(customDir),
			);
		});
	});

	describe("createServices dynamic STORAGE_ROOT integration", () => {
		it("uses customEnv.STORAGE_ROOT for storage.rootDir and disk adapter I/O", async () => {
			const customRoot = await makeTempDir("cloudstorage-services-custom-");
			const services = createStorageTestServices(customRoot);

			try {
				expect(services.storage.rootDir).toBe(resolve(customRoot));

				const localConnection: StorageConnectionRow = {
					id: "conn_test_local",
					name: "测试本地存储",
					type: "local",
					isDefault: true,
					basePath: "",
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
				};

				const adapter = services.storage.adapterFor(localConnection);
				const objectKey = "test-bucket/hello.txt";
				const payload = "dynamic-storage-root-payload";

				await adapter.putObject(objectKey, Buffer.from(payload, "utf8"), {
					contentType: "text/plain",
				});

				const diskContent = await readFile(
					join(resolve(customRoot), objectKey),
					"utf8",
				);
				expect(diskContent).toBe(payload);

				const fetched = await adapter.getObject(objectKey);
				expect(await readStreamToString(fetched.stream)).toBe(payload);
			} finally {
				await services.close();
			}
		});

		it("falls back to <repoRoot>/storage when customEnv.STORAGE_ROOT is whitespace", async () => {
			const services = createStorageTestServices("   ");

			try {
				expect(services.storage.rootDir).toBe(DEFAULT_STORAGE_ROOT);
			} finally {
				await services.close();
			}
		});
	});
});
