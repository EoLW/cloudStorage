import { existsSync, readFileSync } from "node:fs";
import { join, parse, resolve } from "node:path";

function parseEnvValue(rawValue: string): string {
	const trimmed = rawValue.trim();
	if (!trimmed) {
		return "";
	}

	const first = trimmed[0];
	if (first === '"' || first === "'") {
		let parsed = "";
		let closed = false;
		for (let i = 1; i < trimmed.length; i += 1) {
			const ch = trimmed[i] ?? "";
			if (ch === "\\" && i + 1 < trimmed.length) {
				const next = trimmed[i + 1] ?? "";
				if (next === "\\" || next === first) {
					parsed += next;
					i += 1;
					continue;
				}
				parsed += ch + next;
				i += 1;
				continue;
			}
			if (ch === first) {
				closed = true;
				break;
			}
			parsed += ch;
		}
		if (closed) {
			return parsed;
		}
		return trimmed;
	}

	if (trimmed.startsWith("#")) {
		return "";
	}
	const inlineComment = trimmed.search(/\s+#/);
	if (inlineComment >= 0) {
		return trimmed.slice(0, inlineComment).trimEnd();
	}
	return trimmed;
}

export function parseRootEnv(envText: string): Record<string, string> {
	const result: Record<string, string> = {};
	const content = envText.startsWith("\uFEFF") ? envText.slice(1) : envText;
	for (const rawLine of content.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) {
			continue;
		}
		const normalized =
			trimmed.startsWith("export ") || trimmed.startsWith("export\t")
				? trimmed.slice("export".length).trimStart()
				: trimmed;
		const eqIndex = normalized.indexOf("=");
		if (eqIndex <= 0) {
			continue;
		}
		const key = normalized.slice(0, eqIndex).trim();
		if (!/^[A-Z0-9_]+$/.test(key)) {
			continue;
		}
		result[key] = parseEnvValue(normalized.slice(eqIndex + 1));
	}
	return result;
}

export function readRootEnv(root: string): Record<string, string> {
	const envPath = join(root, ".env");
	if (!existsSync(envPath)) {
		return {};
	}
	return parseRootEnv(readFileSync(envPath, "utf8"));
}

export function readRootEnvValue(
	root: string,
	key: string,
): string | undefined {
	const parsed = readRootEnv(root);
	return parsed[key];
}

export function loadRootEnv(root: string): void {
	const parsed = readRootEnv(root);
	for (const [key, value] of Object.entries(parsed)) {
		if (!process.env[key]) {
			process.env[key] = value;
		}
	}
}

export function resolveStorageRoot(root: string, rawOverride?: string): string {
	const rawStorageRoot =
		rawOverride !== undefined
			? rawOverride.trim()
			: process.env.STORAGE_ROOT?.trim();
	const normalizedRoot = resolve(root);
	const storageRoot = rawStorageRoot
		? resolve(normalizedRoot, rawStorageRoot)
		: join(normalizedRoot, "storage");
	const fsRoot = parse(storageRoot).root;
	const samePath = (a: string, b: string) =>
		process.platform === "win32"
			? a.toLowerCase() === b.toLowerCase()
			: a === b;
	if (samePath(storageRoot, normalizedRoot) || samePath(storageRoot, fsRoot)) {
		throw new Error(`不安全的 STORAGE_ROOT 路径：${storageRoot}`);
	}
	return storageRoot;
}
