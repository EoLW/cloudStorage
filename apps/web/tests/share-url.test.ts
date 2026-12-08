import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveSharePageUrl, sharePageUrl } from "../src/lib/share-url";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("resolveSharePageUrl", () => {
	it("preserves absolute http and https URLs", () => {
		vi.stubGlobal("window", {
			location: { origin: "https://drive.example.com" },
		});

		expect(resolveSharePageUrl("https://cdn.example.com/s/token-1")).toBe(
			"https://cdn.example.com/s/token-1",
		);
		expect(resolveSharePageUrl("http://127.0.0.1:3001/s/token-2")).toBe(
			"http://127.0.0.1:3001/s/token-2",
		);
	});

	it("prepends window.location.origin for relative /s/ paths in browser", () => {
		vi.stubGlobal("window", {
			location: { origin: "https://cloud.internal:8443" },
		});

		expect(resolveSharePageUrl("/s/abc123", "abc123")).toBe(
			"https://cloud.internal:8443/s/abc123",
		);
		expect(resolveSharePageUrl("/s/only-path")).toBe(
			"https://cloud.internal:8443/s/only-path",
		);
	});

	it("keeps relative path when window is undefined (SSR / Node)", () => {
		expect(resolveSharePageUrl("/s/ssr-token")).toBe("/s/ssr-token");
		expect(sharePageUrl("ssr-token")).toBe("/s/ssr-token");
	});

	it("falls back to sharePageUrl(token) or empty string for empty inputs", () => {
		vi.stubGlobal("window", {
			location: { origin: "http://localhost:3001" },
		});

		expect(resolveSharePageUrl("", "tok-1")).toBe(
			"http://localhost:3001/s/tok-1",
		);
		expect(resolveSharePageUrl(null, "tok-2")).toBe(
			"http://localhost:3001/s/tok-2",
		);
		expect(resolveSharePageUrl(undefined, "tok-3")).toBe(
			"http://localhost:3001/s/tok-3",
		);
		expect(resolveSharePageUrl("")).toBe("");
		expect(resolveSharePageUrl(null)).toBe("");
		expect(resolveSharePageUrl(undefined)).toBe("");
		expect(resolveSharePageUrl("   ")).toBe("");
	});
});
