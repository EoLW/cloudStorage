import { describe, expect, it } from "vitest";

import { resolveForwardedPrefix } from "../src/webdav";

describe("resolveForwardedPrefix", () => {
	it("规范化合法的单个或多级路径前缀", () => {
		expect(resolveForwardedPrefix("/api")).toBe("/api");
		expect(resolveForwardedPrefix("/api/")).toBe("/api");
		expect(resolveForwardedPrefix("  /v1/api///  ")).toBe("/v1/api");
		expect(resolveForwardedPrefix("/api, /internal")).toBe("/api");
	});

	it("忽略空值、根路径与不合法前缀", () => {
		expect(resolveForwardedPrefix(undefined)).toBe("");
		expect(resolveForwardedPrefix(null)).toBe("");
		expect(resolveForwardedPrefix("")).toBe("");
		expect(resolveForwardedPrefix("/")).toBe("");
		expect(resolveForwardedPrefix("///")).toBe("");
		expect(resolveForwardedPrefix("api")).toBe("");
		expect(resolveForwardedPrefix("https://evil.example/api")).toBe("");
		expect(resolveForwardedPrefix("/api/../admin")).toBe("");
		expect(resolveForwardedPrefix("/api?x=1")).toBe("");
		expect(resolveForwardedPrefix("/api//double")).toBe("");
	});
});
