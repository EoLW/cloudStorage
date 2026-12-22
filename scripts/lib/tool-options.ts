import { createReporter, parseJsonFlag, usageError } from "./cli";
import { resolveRootDir } from "./env";

export type OptionReader = (key: string) => string | undefined;
export type UsageError = (message: string) => never;

/** 统一处理参数格式、帮助和 JSON 输出。业务参数由对应命令校验。 */
export function toolOptions(
	name: string,
	flags: string[],
	values: Record<string, string>,
) {
	const { args, json } = parseJsonFlag(process.argv.slice(2));
	const reporter = createReporter({ json });
	const usage = [
		`用法：bun run ${name} --`,
		...Object.entries(values).map(([key, label]) => ` [--${key} <${label}>]`),
		...[...flags, "json", "help"].map((key) => ` [--${key}]`),
	].join("");
	const invalid: UsageError = (message) => usageError(json, message, usage);
	const options = new Map<string, string>();
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] ?? "";
		if (arg === "--help" || arg === "-h") {
			reporter.info(usage);
			reporter.finish({ ok: true, usage });
		}
		const key = arg.slice(2);
		if (!arg.startsWith("--") || options.has(key))
			invalid("参数格式有误或重复");
		if (flags.includes(key)) options.set(key, "1");
		else if (Object.hasOwn(values, key)) {
			const value = args[++i] ?? "";
			if (!value.trim() || value.startsWith("--")) invalid(`${arg} 缺少值`);
			options.set(key, value);
		} else invalid("未知参数，请使用 --help 查看用法");
	}
	const get: OptionReader = (key) => options.get(key);
	const has = (key: string) => options.has(key);
	return { reporter, get, has, invalid, root: resolveRootDir() };
}

/** 错误摘要在截断前移除已知凭据、连接串中的认证信息和敏感字段。 */
export function redactDiagnostic(text: string, secrets: readonly string[]) {
	let safe = text;
	for (const secret of secrets) {
		if (!secret) continue;
		safe = safe
			.replaceAll(encodeURIComponent(secret), "[隐藏]")
			.replaceAll(secret, "[隐藏]");
	}
	return safe
		.replace(/(\w+:\/\/)[^/\s]+@/gi, "$1[隐藏]@")
		.replace(/\?[^\s]+/g, "?[隐藏]")
		.replace(
			/(?:authorization|cookie|password|passwd|secret|token|api[_-]?key|密码|令牌)["']?\s*[:=].*|\b(?:bearer|basic)\s+\S+/gi,
			"[隐藏]",
		);
}
