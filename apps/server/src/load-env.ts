import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const ROOT_ENV_PATH = resolve(import.meta.dirname, "../../../.env");

export function parseEnvFile(path: string): Record<string, string> {
	const result: Record<string, string> = {};
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch {
		return result;
	}
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const separator = line.indexOf("=");
		if (separator <= 0) continue;
		const key = line.slice(0, separator).trim();
		let value = line.slice(separator + 1).trim();
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
		if (
			(value.startsWith('"') && value.endsWith('"')) ||
			(value.startsWith("'") && value.endsWith("'"))
		) {
			value = value.slice(1, -1);
		}
		result[key] = value;
	}
	return result;
}

export function loadEnvFile(
	envPath: string,
	targetEnv: Record<string, string | undefined> = process.env,
): boolean {
	if (!existsSync(envPath)) return false;
	const values = parseEnvFile(envPath);
	for (const [key, value] of Object.entries(values)) {
		if (targetEnv[key] === undefined) targetEnv[key] = value;
	}
	return true;
}

export function loadRootEnv(
	rootDir?: string,
	targetEnv: Record<string, string | undefined> = process.env,
): boolean {
	const envPath = rootDir ? resolve(rootDir, ".env") : ROOT_ENV_PATH;
	return loadEnvFile(envPath, targetEnv);
}

loadEnvFile(ROOT_ENV_PATH);
