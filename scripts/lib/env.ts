import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * 根目录 `.env` 的解析与合并。
 *
 * 环境变量优先级：进程环境 > 根目录 `.env`。所有根脚本共享这一份实现，
 * 不依赖应用运行时（Varlock 生成的 env）或测试目录里的辅助模块。
 */

/** 解析 dotenv 文本：支持 BOM、export 前缀、单/双引号与行内注释。 */
export function parseEnvFile(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const normalized =
			trimmed.startsWith("export ") || trimmed.startsWith("export\t")
				? trimmed.slice("export".length).trimStart()
				: trimmed;
		const equalsIndex = normalized.indexOf("=");
		if (equalsIndex <= 0) continue;
		const key = normalized.slice(0, equalsIndex).trim();
		if (!/^[A-Z0-9_]+$/.test(key)) continue;
		result[key] = parseEnvValue(normalized.slice(equalsIndex + 1));
	}
	return result;
}

function parseEnvValue(rawValue: string): string {
	const trimmed = rawValue.trim();
	if (!trimmed) return "";
	const first = trimmed[0] ?? "";
	if (first === '"' || first === "'") {
		let parsed = "";
		let closed = false;
		for (let index = 1; index < trimmed.length; index += 1) {
			const character = trimmed[index] ?? "";
			if (character === "\\" && index + 1 < trimmed.length) {
				const next = trimmed[index + 1] ?? "";
				if (next === "\\" || next === first) {
					parsed += next;
					index += 1;
					continue;
				}
				parsed += character + next;
				index += 1;
				continue;
			}
			if (character === first) {
				closed = true;
				break;
			}
			parsed += character;
		}
		return closed ? parsed : trimmed;
	}
	if (trimmed.startsWith("#")) return "";
	const inlineComment = trimmed.search(/\s+#/);
	return inlineComment >= 0
		? trimmed.slice(0, inlineComment).trimEnd()
		: trimmed;
}

/** 读取根目录 `.env`（不存在时返回空对象）。 */
export function readRootEnv(root: string): Record<string, string> {
	const envPath = resolve(root, ".env");
	if (!existsSync(envPath)) return {};
	return parseEnvFile(readFileSync(envPath, "utf8"));
}

/** 合并根 `.env` 与进程环境，进程环境优先。 */
export function resolveEnv(
	root: string,
	source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
	const merged = { ...readRootEnv(root) };
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined) merged[key] = value;
	}
	return merged;
}

/** 读取一个环境值：自动 trim，空字符串回退到默认值。 */
export function envValue(
	env: Record<string, string>,
	key: string,
	fallback = "",
): string {
	const value = env[key]?.trim();
	return value ? value : fallback;
}

/**
 * 根脚本工作目录：默认当前目录，可用 CLOUDSTORAGE_ROOT 覆盖。
 *
 * 命令由 `bun run` 在仓库根目录执行；测试 fixture 通过切换 cwd 模拟不同根目录。
 */
export function resolveRootDir(
	cwd: string = process.cwd(),
	source: NodeJS.ProcessEnv = process.env,
): string {
	const configured = source.CLOUDSTORAGE_ROOT?.trim();
	return resolve(configured || cwd);
}
