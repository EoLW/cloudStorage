import { afterEach, describe, expect, it, vi } from "vitest";

import {
	getApiBaseUrl,
	getRuntimeApiUrl,
	hasInitializedRuntimeApiUrl,
	normalizeConfiguredApiUrl,
	resetRuntimeConfigForTests,
	resolveClientApiBaseUrl,
	resolveMcpEndpoint,
	resolveWebdavEndpoint,
	setRuntimeApiUrl,
	subscribeRuntimeConfig,
} from "../src/lib/runtime-config";
import { UploadController } from "../src/lib/upload-controller";

afterEach(() => {
	resetRuntimeConfigForTests();
	vi.unstubAllGlobals();
});

describe("runtime-config", () => {
	it("normalizes API_URL by trimming whitespace and trailing slashes", () => {
		expect(normalizeConfiguredApiUrl(undefined)).toBe("");
		expect(normalizeConfiguredApiUrl(null)).toBe("");
		expect(normalizeConfiguredApiUrl("   ")).toBe("");
		expect(normalizeConfiguredApiUrl("  http://localhost:3000///  ")).toBe(
			"http://localhost:3000",
		);
		expect(normalizeConfiguredApiUrl("/custom-api/")).toBe("/custom-api");
	});

	it("resolves <origin>/api when API_URL is empty in browser and /api during SSR", () => {
		expect(resolveClientApiBaseUrl("")).toBe("/api");
		expect(resolveClientApiBaseUrl("", "http://localhost:3001")).toBe(
			"http://localhost:3001/api",
		);

		vi.stubGlobal("window", {
			location: { origin: "https://drive.example.com:8443" },
		});
		expect(resolveClientApiBaseUrl("")).toBe(
			"https://drive.example.com:8443/api",
		);
	});

	it("resolves configured absolute and relative API_URL values", () => {
		expect(
			resolveClientApiBaseUrl(
				"https://api.example.com/",
				"https://web.example.com",
			),
		).toBe("https://api.example.com");

		expect(resolveClientApiBaseUrl("/backend/", "http://localhost:3001")).toBe(
			"http://localhost:3001/backend",
		);

		expect(resolveClientApiBaseUrl("/backend/")).toBe("/backend");
	});

	it("resolves WebDAV endpoint from configured API_URL or origin + /webdav fallback", () => {
		expect(resolveWebdavEndpoint("", "http://localhost:3001")).toBe(
			"http://localhost:3001/webdav",
		);
		expect(
			resolveWebdavEndpoint("http://127.0.0.1:3000/", "http://localhost:3001"),
		).toBe("http://127.0.0.1:3000/webdav");
		expect(resolveWebdavEndpoint("/custom-api/", "http://localhost:3001")).toBe(
			"http://localhost:3001/custom-api/webdav",
		);
		expect(resolveWebdavEndpoint("")).toBe("/webdav");
	});

	it("MCP 地址优先使用配置的绝对地址或相对前缀，默认直接挂在当前源", () => {
		const origin = "http://192.168.1.8:3001";
		expect(resolveMcpEndpoint(" https://api.example.com/// ", origin)).toBe(
			"https://api.example.com/mcp",
		);
		expect(resolveMcpEndpoint("/gateway/", origin)).toBe(
			"http://192.168.1.8:3001/gateway/mcp",
		);
		expect(resolveMcpEndpoint(" ", origin)).toBe("http://192.168.1.8:3001/mcp");
		expect(resolveMcpEndpoint("")).toBe("/mcp");
	});

	it("tracks runtime API_URL store updates and notifies subscribers", () => {
		vi.stubGlobal("window", {
			location: { origin: "http://localhost:3001" },
		});

		expect(hasInitializedRuntimeApiUrl()).toBe(false);
		expect(getApiBaseUrl()).toBe("http://localhost:3001/api");

		const listener = vi.fn();
		const unsubscribe = subscribeRuntimeConfig(listener);

		setRuntimeApiUrl("");
		expect(hasInitializedRuntimeApiUrl()).toBe(true);
		expect(listener).toHaveBeenCalledTimes(1);
		expect(getApiBaseUrl()).toBe("http://localhost:3001/api");

		// Duplicate value does not re-notify
		setRuntimeApiUrl("   ");
		expect(listener).toHaveBeenCalledTimes(1);

		setRuntimeApiUrl("http://127.0.0.1:3000/");
		expect(listener).toHaveBeenCalledTimes(2);
		expect(getRuntimeApiUrl()).toBe("http://127.0.0.1:3000");
		expect(getApiBaseUrl()).toBe("http://127.0.0.1:3000");

		setRuntimeApiUrl("");
		expect(listener).toHaveBeenCalledTimes(3);
		expect(getApiBaseUrl()).toBe("http://localhost:3001/api");

		unsubscribe();
		setRuntimeApiUrl("https://cdn.example.com");
		expect(listener).toHaveBeenCalledTimes(3);
	});

	it("supports dynamic serverBaseUrl getter in UploadController", async () => {
		let currentBase = "http://localhost:3001/api";
		const calledUrls: string[] = [];

		const controller = new UploadController({
			api: {
				uploads: {
					list: vi.fn(async () => ({ items: [] })),
					create: vi.fn(async () => ({
						skipped: false,
						task: {
							id: "dyn-1",
							name: "dyn.bin",
							relativePath: "dyn.bin",
							size: 4,
							uploadedBytes: 0,
							status: "queued" as const,
							error: null,
							mimeType: "application/octet-stream",
							mode: "local" as const,
							chunkSize: 4,
							connectionId: "conn-1",
							connectionType: "local" as const,
							parentId: null,
							createdAt: "2026-01-01T00:00:00.000Z",
							updatedAt: "2026-01-01T00:00:00.000Z",
						},
					})),
					get: vi.fn(async () => {
						throw new Error("未被调用");
					}),
					lease: vi.fn(async () => ({
						held: true,
						leaseId: "lease-dyn",
						uploadedBytes: 0,
					})),
					pause: vi.fn(async () => ({ ok: true })),
					resume: vi.fn(async () => ({ ok: true })),
					cancel: vi.fn(async () => ({ ok: true })),
					complete: vi.fn(async () => ({ node: { name: "dyn.bin" } })),
					presign: vi.fn(async () => ({ parts: [] })),
					completeCloud: vi.fn(async () => ({ node: { name: "dyn.bin" } })),
				},
				files: {
					createFolder: vi.fn(async () => ({ node: { id: "f1" } })),
					list: vi.fn(async () => ({ items: [] })),
				},
				settings: {
					get: vi.fn(async () => ({ quota: { maxConcurrentUploads: 2 } })),
				},
			},
			fetch: vi.fn(async (input: RequestInfo | URL) => {
				calledUrls.push(String(input));
				return new Response(
					JSON.stringify({ uploadedBytes: 4, completed: true }),
					{ status: 200, headers: { "Content-Type": "application/json" } },
				);
			}) as unknown as typeof globalThis.fetch,
			serverBaseUrl: () => currentBase,
			pumpDelayMs: 0,
		});

		currentBase = "http://127.0.0.1:3999/";
		await controller.enqueueSelection(
			{
				files: [
					{
						file: new File(["1234"], "dyn.bin"),
						path: "dyn.bin",
					},
				],
				folders: [],
			},
			{ parentId: null, conflict: "keepBoth" },
		);

		await vi.waitFor(() => {
			expect(controller.getSnapshot().items[0]?.status).toBe("completed");
		});
		expect(calledUrls).toEqual([
			"http://127.0.0.1:3999/data/uploads/dyn-1/chunks?offset=0",
		]);
		controller.dispose();
	});
});
