import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
	bunExecutable,
	cleanEnv,
	parseLastJsonLine,
	REPO_ROOT,
	runTool,
} from "./harness";

/**
 * 冒烟命令的进程边界测试：只启动 stub HTTP 服务与仓库脚本，不 import scripts/**，
 * 也不对真实数据执行冒烟（--check-only 与 stub 失败路径不会写入任何真实数据）。
 */

interface StubOptions {
	/** /health 的状态码，默认 200。 */
	healthStatus?: number;
	/** /health 的 JSON 响应体，默认全部健康。 */
	healthBody?: Record<string, unknown>;
	/** 其余路径（/rpc/*）的状态码，默认 500，让底层冒烟快速失败。 */
	rpcStatus?: number;
}

interface Stub {
	url: string;
	close(): Promise<void>;
}

function startStub(options: StubOptions = {}): Promise<Stub> {
	const server: Server = createServer((request, response) => {
		const path = request.url ?? "";
		response.setHeader("content-type", "application/json");
		if (path === "/health") {
			response.statusCode = options.healthStatus ?? 200;
			response.end(
				JSON.stringify(
					options.healthBody ?? {
						status: "ok",
						database: true,
						redis: true,
						storage: true,
						queue: true,
					},
				),
			);
			return;
		}
		response.statusCode = options.rpcStatus ?? 500;
		response.end(JSON.stringify({ error: "stub" }));
	});
	return new Promise((resolvePromise, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port =
				typeof address === "object" && address !== null ? address.port : 0;
			resolvePromise({
				url: `http://127.0.0.1:${port}`,
				close: () =>
					new Promise<void>((resolveClose, rejectClose) => {
						server.close((error) =>
							error ? rejectClose(error) : resolveClose(),
						);
					}),
			});
		});
	});
}

/** 找一个当前关闭的本机端口（先监听再关闭），用于不可达场景。 */
async function closedPortUrl(): Promise<string> {
	const stub = await startStub();
	await stub.close();
	return stub.url;
}

interface AsyncRun {
	status: number | null;
	stdout: string;
	stderr: string;
}

/**
 * 异步启动仓库脚本：stub 服务器运行在本测试进程里，必须让出事件循环，
 * 不能用 spawnSync 阻塞（否则子进程的 /health 请求永远等不到响应）。
 */
function runToolAsync(
	script: string,
	args: readonly string[],
	env: NodeJS.ProcessEnv,
): Promise<AsyncRun> {
	return new Promise((resolvePromise, reject) => {
		const child = spawn(
			bunExecutable(),
			[resolve(REPO_ROOT, script), ...args],
			{
				cwd: REPO_ROOT,
				env,
				shell: false,
				windowsHide: true,
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.once("error", reject);
		child.once("close", (status) => {
			resolvePromise({ status, stdout, stderr });
		});
	});
}

function combined(run: { stdout: string; stderr: string }): string {
	return `${run.stdout}\n${run.stderr}`;
}

describe("功能冒烟命令（smoke）", () => {
	let stub: Stub;

	beforeAll(async () => {
		stub = await startStub();
	});

	afterAll(async () => {
		await stub.close();
	});

	it("--check-only 打印目标地址、健康、账号变量与数据提醒，且不执行冒烟", async () => {
		const run = await runToolAsync(
			"scripts/smoke.ts",
			["--check-only"],
			cleanEnv({ BASE_URL: stub.url }),
		);
		expect(run.status).toBe(0);
		for (const text of [
			"目标地址",
			stub.url,
			"API /health",
			"SMOKE_USERNAME",
			"SMOKE_PASSWORD",
			"管理员口令状态",
			"数据提醒",
			"未执行冒烟",
		]) {
			expect(run.stdout).toContain(text);
		}
		expect(run.stdout).not.toContain("运行功能冒烟");
	});

	it("--check-only --json 的 stdout 只有一行 JSON 且 ok=true", async () => {
		const run = await runToolAsync(
			"scripts/smoke.ts",
			["--check-only", "--json"],
			cleanEnv({ BASE_URL: stub.url }),
		);
		const json = parseLastJsonLine<{
			ok: boolean;
			phase: string;
			checkOnly: boolean;
			baseUrl: string;
		}>(run.stdout);
		expect(run.status).toBe(0);
		expect(run.stdout.trim().split(/\r?\n/)).toHaveLength(1);
		expect(json.ok).toBe(true);
		expect(json.phase).toBe("check");
		expect(json.checkOnly).toBe(true);
		expect(json.baseUrl).toBe(stub.url);
	});

	it("未设置 BASE_URL 时默认 http://127.0.0.1:3000 并提示可覆盖", () => {
		const run = runTool("scripts/smoke.ts", ["--check-only"], {
			env: cleanEnv(),
			timeoutMs: 30_000,
		});
		const output = combined(run);
		expect(output).toContain("http://127.0.0.1:3000");
		expect(output).toContain("BASE_URL");
		expect(output).toContain("默认");
	});

	it("健康检查降级时退出码 1，并给出 bun run dev / doctor 修复提示", async () => {
		const degraded = await startStub({
			healthStatus: 503,
			healthBody: {
				status: "degraded",
				database: false,
				redis: true,
				storage: true,
				queue: false,
			},
		});
		try {
			const run = await runToolAsync(
				"scripts/smoke.ts",
				["--check-only"],
				cleanEnv({ BASE_URL: degraded.url }),
			);
			expect(run.status).toBe(1);
			const output = combined(run);
			expect(output).toContain("503");
			expect(output).toContain("bun run dev");
			expect(output).toContain("bun run doctor");
			expect(output).toContain("未执行冒烟");
		} finally {
			await degraded.close();
		}
	});

	it("目标不可达时退出码 1，并给出可读原因与修复命令", async () => {
		const url = await closedPortUrl();
		const run = runTool("scripts/smoke.ts", ["--check-only"], {
			env: cleanEnv({ BASE_URL: url }),
			timeoutMs: 30_000,
		});
		expect(run.status).toBe(1);
		const output = combined(run);
		expect(output).toContain(url);
		expect(output).toMatch(/不可达|请求失败|无法连接/);
		expect(output).toContain("bun run dev");
		expect(output).toContain("bun run doctor");
	});

	it("非法 BASE_URL 按参数用法错误退出码 2", () => {
		const run = runTool("scripts/smoke.ts", ["--check-only"], {
			env: cleanEnv({ BASE_URL: "not a url" }),
			timeoutMs: 30_000,
		});
		expect(run.status).toBe(2);
		expect(combined(run)).toContain("BASE_URL");
	});

	it("前置条件通过后运行底层冒烟并透传失败退出码（stub，不触碰真实数据）", async () => {
		const failing = await startStub({ rpcStatus: 500 });
		try {
			const run = await runToolAsync(
				"scripts/smoke.ts",
				[],
				cleanEnv({ BASE_URL: failing.url }),
			);
			expect(run.status).toBe(1);
			expect(run.stdout).toContain("运行功能冒烟");
			expect(run.stdout).toContain("退出码 1");
		} finally {
			await failing.close();
		}
	});
});

describe("实机冒烟命令（smoke:live）", () => {
	let stub: Stub;

	beforeAll(async () => {
		stub = await startStub();
	});

	afterAll(async () => {
		await stub.close();
	});

	it("--check-only 打印旧/新密码变量与创始人改密提醒", async () => {
		const run = await runToolAsync(
			"scripts/smoke-live.ts",
			["--check-only"],
			cleanEnv({ BASE_URL: stub.url }),
		);
		expect(run.status).toBe(0);
		for (const text of [
			"实机冒烟",
			"SMOKE_OLD_PASSWORD",
			"SMOKE_NEW_PASSWORD",
			"管理员口令状态",
			"修改创始人密码",
			"数据提醒",
			"未执行冒烟",
		]) {
			expect(run.stdout).toContain(text);
		}
		expect(run.stdout).not.toContain("运行实机冒烟");
	});
});
