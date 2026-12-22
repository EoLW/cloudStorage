import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnvFile, resolveEnv, resolveRootDir } from "./env";

/** 校验验收目标，避免将 URL 凭据或查询参数带入报告。 */
export function targetUrl(input: string, api = false) {
	try {
		const url = new URL(input);
		if (
			!["http:", "https:"].includes(url.protocol) ||
			url.username ||
			url.password ||
			url.search ||
			url.hash ||
			(!api && url.pathname !== "/")
		)
			throw new Error();
		return url.href.replace(/\/+$/, "");
	} catch {
		throw new Error(
			"请使用不带凭据、查询参数或片段的 HTTP(S) " +
				(api ? "API 地址" : "Web 根地址"),
		);
	}
}

/** 读取验收配置。只有 summary 可直接写入日志或报告。 */
export function acceptanceEnv(root = resolveRootDir(), target?: string) {
	const file = resolve(root, ".env.acceptance.local");
	const local = existsSync(file)
		? parseEnvFile(readFileSync(file, "utf8"))
		: {};
	const env = resolveEnv(root, { ...local, ...process.env });
	const web = targetUrl(
		target || env.ACCEPTANCE_WEB_URL || "http://127.0.0.1:3001",
	);
	const api = targetUrl(env.ACCEPTANCE_API_URL || `${web}/api`, true);
	const username = env.ACCEPTANCE_USERNAME?.trim() || "";
	const password = env.ACCEPTANCE_PASSWORD || "";
	const summary = {
		web,
		api,
		username: username ? "已设置" : "未设置",
		password: password ? "已设置（已隐藏）" : "未设置",
	};
	return { web, api, username, password, summary };
}

/** 仅校验凭据是否已配置，预检阶段不尝试登录。 */
export function requireCredentials(config: ReturnType<typeof acceptanceEnv>) {
	const missing = [
		!config.username && "ACCEPTANCE_USERNAME",
		!config.password && "ACCEPTANCE_PASSWORD",
	].filter(Boolean);
	if (missing.length)
		throw new Error(
			"请在根目录 .env.acceptance.local 或进程环境中设置 " +
				missing.join("、") +
				"，可复制 .env.acceptance.example 作为模板",
		);
}
