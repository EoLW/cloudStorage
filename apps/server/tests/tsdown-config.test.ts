import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import config from "../tsdown.config";

interface PackageManifest {
	name?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
}

interface LockPackageMeta {
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	os?: string | string[];
	cpu?: string | string[];
	libc?: string | string[];
}

type LockEntry = [string, string, LockPackageMeta?, string?];

interface BunLock {
	packages: Record<string, LockEntry>;
}

interface WorkspacePackage {
	manifest: PackageManifest;
}

interface DepsConfigLike {
	alwaysBundle?: unknown;
	neverBundle?: unknown;
}

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** bun.lock 是带尾逗号的 JSONC，去掉字符串外的尾逗号后解析。 */
function readJsonc<T>(path: string): T {
	const text = readFileSync(path, "utf8");
	let result = "";
	let inString = false;
	let escaped = false;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index];
		if (char === undefined) continue;
		if (inString) {
			result += char;
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			result += char;
			continue;
		}
		if (char === ",") {
			let next = index + 1;
			while (next < text.length && /\s/.test(text[next] ?? "")) next += 1;
			const following = text[next];
			if (following === "}" || following === "]") continue;
		}
		result += char;
	}
	return JSON.parse(result) as T;
}

function packageNameOf(specifier: string): string {
	const segments = specifier.split("/");
	const first = segments[0];
	if (!first) return specifier;
	if (first.startsWith("@")) {
		const second = segments[1];
		return second ? `${first}/${second}` : first;
	}
	return first;
}

function ruleMatcher(rule: unknown): (specifier: string) => boolean {
	if (typeof rule === "string") {
		return (specifier) =>
			specifier === rule || specifier.startsWith(`${rule}/`);
	}
	if (rule instanceof RegExp) {
		return (specifier) => {
			rule.lastIndex = 0;
			return rule.test(specifier);
		};
	}
	if (typeof rule === "function") {
		const matcher = rule as (
			id: string,
			importer: string | undefined,
		) => unknown;
		return (specifier) => Boolean(matcher(specifier, undefined));
	}
	return () => false;
}

function collectMatchers(value: unknown): ((specifier: string) => boolean)[] {
	if (
		value === undefined ||
		value === null ||
		value === true ||
		value === false
	) {
		return [];
	}
	if (Array.isArray(value)) {
		return value.flatMap((item) => collectMatchers(item));
	}
	return [ruleMatcher(value)];
}

function findWorkspacePackages(): Map<string, WorkspacePackage> {
	const result = new Map<string, WorkspacePackage>();
	for (const base of ["apps", "packages"]) {
		const baseDir = join(REPO_ROOT, base);
		if (!existsSync(baseDir)) continue;
		for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = join(baseDir, entry.name);
			const manifestPath = join(dir, "package.json");
			if (!existsSync(manifestPath)) continue;
			const manifest = readJson<PackageManifest>(manifestPath);
			if (manifest.name) result.set(manifest.name, { manifest });
		}
	}
	return result;
}

const lock = readJsonc<BunLock>(join(REPO_ROOT, "bun.lock"));
const serverManifest = readJson<PackageManifest>(
	join(REPO_ROOT, "apps/server/package.json"),
);
const serverDependencies = new Set([
	...Object.keys(serverManifest.dependencies ?? {}),
	...Object.keys(serverManifest.optionalDependencies ?? {}),
]);
const workspacePackages = findWorkspacePackages();
const depsConfig =
	(config as unknown as { deps?: DepsConfigLike }).deps ??
	({} as DepsConfigLike);
const neverBundleAll = depsConfig.neverBundle === true;
const alwaysBundleMatchers = collectMatchers(depsConfig.alwaysBundle);
const neverBundleMatchers = collectMatchers(depsConfig.neverBundle);

function matchesAlwaysBundle(specifier: string): boolean {
	return alwaysBundleMatchers.some((matches) => matches(specifier));
}

function matchesNeverBundle(specifier: string): boolean {
	if (neverBundleAll) return true;
	return neverBundleMatchers.some((matches) => matches(specifier));
}

/**
 * 近似 tsdown 的依赖处理规则：neverBundle 优先外部化，alwaysBundle 强制打包，
 * 其余直接声明在 apps/server 的依赖由 tsdown 自动外部化，未声明的传递依赖会被打进产物。
 */
function isBundled(specifier: string): boolean {
	if (matchesNeverBundle(specifier)) return false;
	if (matchesAlwaysBundle(specifier)) return true;
	return !serverDependencies.has(packageNameOf(specifier));
}

function isPlatformSpecific(packageName: string, seen: Set<string>): boolean {
	if (seen.has(packageName)) return false;
	seen.add(packageName);
	const entry = lock.packages[packageName];
	if (!entry) return false;
	const meta = entry[2] ?? {};
	if (
		meta.os !== undefined ||
		meta.cpu !== undefined ||
		meta.libc !== undefined
	) {
		return true;
	}
	const dependencyNames = [
		...Object.keys(meta.dependencies ?? {}),
		...Object.keys(meta.optionalDependencies ?? {}),
	];
	return dependencyNames.some((dependency) =>
		isPlatformSpecific(dependency, seen),
	);
}

/**
 * 找出会被打进服务端产物的 workspace 包所依赖的第三方运行时依赖里，
 * 携带平台相关（os/cpu/libc）可选依赖或子依赖的包。
 */
function collectRequiredExternals(): string[] {
	const server = workspacePackages.get(serverManifest.name ?? "server");
	if (!server) return [];
	const visited = new Set<string>();
	const queue = Object.keys(server.manifest.dependencies ?? {}).filter(
		(name) => workspacePackages.has(name) && matchesAlwaysBundle(name),
	);
	const externals = new Set<string>();
	while (queue.length > 0) {
		const name = queue.shift();
		if (!name || visited.has(name)) continue;
		visited.add(name);
		const manifest = workspacePackages.get(name)?.manifest;
		if (!manifest) continue;
		for (const dependency of Object.keys(manifest.dependencies ?? {})) {
			if (workspacePackages.has(dependency)) {
				if (matchesAlwaysBundle(dependency)) queue.push(dependency);
				continue;
			}
			externals.add(dependency);
		}
	}
	return [...externals].filter((name) => isPlatformSpecific(name, new Set()));
}

const requiredExternals = collectRequiredExternals();
const REQUIRED_SERVER_RUNTIME_EXTERNALS = [
	"sharp",
	"archiver",
	"unzipper",
	"unpdf",
	"mammoth",
] as const;
const SERVER_MANIFEST_DECLARED_EXTERNALS = ["unpdf", "mammoth"] as const;
const segmentArbitrary = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const subpathArbitrary = fc.array(segmentArbitrary, { maxLength: 4 });

describe("服务端构建依赖外部化属性", () => {
	it("依赖图中包含平台相关依赖，避免属性空转", () => {
		expect(requiredExternals).toContain("sharp");
	});

	it("服务端运行时原生与动态解析依赖（含 unpdf/mammoth/sharp/archiver/unzipper）及其任意子路径均在 neverBundle 且不被打包", () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...REQUIRED_SERVER_RUNTIME_EXTERNALS),
				subpathArbitrary,
				(packageName, subpath) => {
					const specifier = [packageName, ...subpath].join("/");
					expect(
						matchesNeverBundle(specifier),
						`${specifier} 必须命中 tsdown.config.ts 的 neverBundle`,
					).toBe(true);
					expect(
						isBundled(specifier),
						`${specifier} 不应被打包进服务端产物`,
					).toBe(false);
				},
			),
			{ numRuns: 200 },
		);
	});

	it("PDF/DOCX 动态解析依赖（unpdf/mammoth）必须在 apps/server/package.json 显式声明（兼容 Bun isolated linker）", () => {
		fc.assert(
			fc.property(
				fc.constantFrom(...SERVER_MANIFEST_DECLARED_EXTERNALS),
				(packageName) => {
					expect(
						serverDependencies.has(packageName),
						`${packageName} 必须在 apps/server/package.json 显式声明`,
					).toBe(true);
				},
			),
			{ numRuns: 100 },
		);
	});

	it("平台相关依赖及其任意子路径都不会被打进服务端产物", () => {
		expect(requiredExternals.length).toBeGreaterThan(0);
		fc.assert(
			fc.property(
				fc.constantFrom(...requiredExternals),
				subpathArbitrary,
				(packageName, subpath) => {
					const specifier = [packageName, ...subpath].join("/");
					expect(
						isBundled(specifier),
						`${specifier} 不应被打包进服务端产物`,
					).toBe(false);
				},
			),
			{ numRuns: 200 },
		);
	});

	it("workspace 包及其任意子路径始终命中 alwaysBundle，且不被 neverBundle 误伤", () => {
		fc.assert(
			fc.property(
				fc.stringMatching(/^[a-z][a-z0-9-]*$/),
				subpathArbitrary,
				(name, subpath) => {
					const specifier = [`@cloudstorage/${name}`, ...subpath].join("/");
					expect(
						matchesAlwaysBundle(specifier),
						`${specifier} 应命中 alwaysBundle`,
					).toBe(true);
					expect(
						matchesNeverBundle(specifier),
						`${specifier} 不应命中 neverBundle`,
					).toBe(false);
				},
			),
			{ numRuns: 200 },
		);
	});
});
