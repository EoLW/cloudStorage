import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	corpusDirectory,
	loadConfig,
	type Options,
	optionsSchema,
} from "./evals/config";
import { createReporter, parseJsonFlag, usageError } from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import {
	type LogFileWriter,
	openLogFileWriter,
	resolveLogFilePath,
} from "./lib/logs";

const usage =
	"用法：bun run eval:rag -- [--validate-only | --check-only | --suite smoke|core|full] [--corpus-dir 目录] [--gate warn|strict --baseline 文件] [--tag 标签] [--save-raw] [--judge] [--include-indirect-injection --allow-fixture-upload] [--json]";
const { args, json } = parseJsonFlag(process.argv.slice(2));
const reporter = createReporter({ json });

function parse(): Options {
	try {
		const { values: v } = parseArgs({
			args,
			options: {
				"validate-only": { type: "boolean" },
				"check-only": { type: "boolean" },
				"corpus-dir": { type: "string" },
				suite: { type: "string" },
				tag: { type: "string" },
				"save-raw": { type: "boolean" },
				judge: { type: "boolean" },
				gate: { type: "string" },
				baseline: { type: "string" },
				"include-indirect-injection": { type: "boolean" },
				"allow-fixture-upload": { type: "boolean" },
			},
		});
		if (v["include-indirect-injection"] !== v["allow-fixture-upload"])
			throw new Error();
		if (!v["validate-only"] && !v["check-only"] && !v.suite) throw new Error();
		return optionsSchema.parse({
			validate: v["validate-only"],
			check: v["check-only"],
			corpusDir: v["corpus-dir"],
			suite: v.suite,
			tag: v.tag,
			saveRaw: v["save-raw"],
			judge: v.judge,
			gate: v.gate,
			baseline: v.baseline,
			fixtures: v["include-indirect-injection"],
		});
	} catch {
		usageError(json, "评测参数无效或缺少必要的确认开关", usage);
	}
}

const logPath = resolveLogFilePath("rag-eval.log");
let log: LogFileWriter | undefined;
function showFailureLog() {
	reporter.info(`评测日志：${log?.filePath ?? logPath}`);
}
async function runEvaluation() {
	const options = parse();
	log = openLogFileWriter({ name: "rag-eval", filePath: logPath });
	const root = resolveRootDir();
	const { validateOffline } = await import("./evals/schema");
	const validation = await validateOffline(
		options.corpusDir ?? corpusDirectory(root),
	);
	if (options.validate) {
		reporter.ok(
			"离线校验通过",
			validation.documents +
				" 份清单、" +
				validation.cases +
				" 题、" +
				validation.fixtures +
				" 份单块夹具，" +
				(validation.chunks === null
					? "未指定原文目录"
					: `实测 ${validation.chunks} 块`),
		);
		reporter.finish({ ok: true, status: "validated", ...validation });
	}
	const config = loadConfig(options, root);
	const { evaluate } = await import("./evals/evaluate");
	const { baselineSchema } = await import("./evals/gate");
	const baseline = options.baseline
		? baselineSchema.parse(
				JSON.parse(readFileSync(resolve(root, options.baseline), "utf8")),
			)
		: undefined;
	const { summary } = await evaluate({
		root,
		options,
		config,
		baseline,
		progress: (line) => {
			reporter.info(line);
			log?.write(`${line}\n`);
		},
	});
	if (!options.check)
		reporter.info(`质量指标 ${JSON.stringify(summary.metrics.quality)}`);
	if (!summary.ok) showFailureLog();
	reporter.finish(summary);
}
runEvaluation().catch(() => {
	const message =
		"评测准备或产物写入失败，请核对语料、授权、配置、基线和输出目录";
	reporter.fail(message);
	try {
		log?.write(`${message}\n`);
	} catch {
		reporter.warn("评测日志写入失败");
	}
	showFailureLog();
	reporter.finish({
		ok: false,
		status: "failed",
		error: "configuration_or_io",
	});
});
