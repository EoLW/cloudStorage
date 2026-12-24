import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { targetUrl } from "../lib/acceptance-env";
import { parseEnvFile, readRootEnv, resolveRootDir } from "../lib/env";
import { writeStderr } from "../lib/stdio";

const flag = z
	.enum(["0", "1"])
	.default("0")
	.transform((value) => value === "1");
const timeout = z.coerce.number().int().positive().max(2147483647);
const local = (url: string) =>
	["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname);
const trusted = z
	.string()
	.transform((value) => targetUrl(value, true))
	.refine((value) => local(value) || value.startsWith("https://"));

export const configSchema = z.object({
	base: trusted.refine((value) =>
		["/", "/api"].includes(new URL(value).pathname),
	),
	identifier: z.string().trim().min(3).max(254),
	password: z.string().min(1).max(256),
	isolated: flag,
	authorized: flag,
	d12Authorized: flag,
	fixtureParent: z.string().trim().optional(),
	topK: z.coerce.number().int().positive().max(30).optional(),
	minSimilarity: z.coerce.number().min(0).max(1).optional(),
	turnMs: timeout.default(180000),
	idleMs: timeout.default(120000),
	batchMs: timeout.default(2100000),
	cleanupMs: timeout.default(10000),
	indexTimeoutMs: timeout.default(600000),
	breaker: z.coerce.number().int().positive().default(3),
	judge: z
		.object({
			url: trusted,
			model: z.string().min(1),
			key: z.string().min(1),
			authorized: z.literal("1"),
		})
		.optional(),
});
export type Config = z.infer<typeof configSchema>;

export function isolatedInstance(config: Config) {
	return local(config.base) && config.isolated;
}
export function allowRestrictedCorpus(config: Config) {
	return isolatedInstance(config) || config.d12Authorized;
}
export function allowRestrictedJudge(config: Config) {
	return (
		config.d12Authorized ||
		!!(config.judge && local(config.judge.url) && isolatedInstance(config))
	);
}
export const optionsSchema = z
	.strictObject({
		suite: z.enum(["smoke", "core", "full"]).default("smoke"),
		corpusDir: z.string().trim().min(1).optional(),
		check: z.boolean().default(false),
		validate: z.boolean().default(false),
		fixtures: z.boolean().default(false),
		saveRaw: z.boolean().default(false),
		judge: z.boolean().default(false),
		tag: z
			.string()
			.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
			.optional(),
		gate: z.enum(["warn", "strict"]).default("warn"),
		baseline: z.string().min(1).optional(),
	})
	.refine(
		(o) =>
			!(o.check && o.validate) &&
			(!(o.check || o.validate) ||
				!(
					o.fixtures ||
					o.judge ||
					o.baseline ||
					o.saveRaw ||
					o.gate === "strict"
				)) &&
			(!o.fixtures || o.suite !== "smoke") &&
			(o.gate !== "strict" || !!o.baseline),
	);
export type Options = z.infer<typeof optionsSchema>;

export function localEvalEnv(root: string) {
	const file = join(root, ".env.eval.local");
	return existsSync(file) ? parseEnvFile(readFileSync(file, "utf8")) : {};
}
function configLayers(root: string, source: NodeJS.ProcessEnv) {
	return [readRootEnv(root), localEvalEnv(root), source];
}
export function corpusDirectory(root: string) {
	return (
		configLayers(root, process.env)
			.reverse()
			.find((layer) => layer.EVAL_CORPUS_DIR !== undefined)
			?.EVAL_CORPUS_DIR?.trim() || undefined
	);
}
export function loadConfig(
	options: Options,
	root = resolveRootDir(),
	source: NodeJS.ProcessEnv = process.env,
) {
	const layers = configLayers(root, source);
	const env: Record<string, string> = {};
	let legacy = false;
	for (const layer of layers) {
		for (const [name, value] of Object.entries(layer))
			if (value !== undefined) env[name] = value;
		if (
			layer.EVAL_IDENTIFIER !== undefined ||
			layer.EVAL_USERNAME !== undefined
		) {
			legacy = layer.EVAL_IDENTIFIER === undefined;
			env.EVAL_IDENTIFIER = layer.EVAL_IDENTIFIER ?? layer.EVAL_USERNAME ?? "";
		}
	}
	if (legacy) writeStderr("EVAL_USERNAME 已弃用，请迁移至 EVAL_IDENTIFIER。\n");
	const config = configSchema.parse({
		base: env.EVAL_BASE_URL,
		identifier: env.EVAL_IDENTIFIER,
		password: env.EVAL_PASSWORD,
		isolated: env.EVAL_LOCAL_ISOLATED,
		authorized: env.EVAL_EXTERNAL_AUTHORIZED,
		d12Authorized: env.EVAL_D12_AUTHORIZED,
		fixtureParent: env.EVAL_FIXTURE_PARENT_ID,
		topK: env.EVAL_TOP_K || undefined,
		minSimilarity: env.EVAL_MIN_SIMILARITY || undefined,
		turnMs: env.EVAL_TURN_MS,
		idleMs: env.EVAL_IDLE_MS,
		batchMs: env.EVAL_BATCH_MS,
		cleanupMs: env.EVAL_CLEANUP_MS,
		indexTimeoutMs: env.EVAL_INDEX_TIMEOUT_MS,
		breaker: env.EVAL_BREAKER,
		judge: options.judge
			? {
					url: env.EVAL_JUDGE_URL,
					model: env.EVAL_JUDGE_MODEL,
					key: env.EVAL_JUDGE_KEY,
					authorized: env.EVAL_JUDGE_AUTHORIZED,
				}
			: undefined,
	});
	const ci =
		source.CI === "true" ||
		source.CI === "1" ||
		source.GITHUB_ACTIONS === "true";
	const isolated = isolatedInstance(config) && !ci;
	if (
		(ci && (options.saveRaw || local(config.base))) ||
		(!options.check && !isolated && !config.authorized) ||
		(options.fixtures && (!isolated || !config.fixtureParent))
	)
		throw new Error("未满足隔离或外发授权要求");
	return config;
}
