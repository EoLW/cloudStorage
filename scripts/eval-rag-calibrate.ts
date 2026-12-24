import { parseArgs } from "node:util";
import {
	CalibrationError,
	calibrate,
	calibrationConfig,
	calibrationOptions,
	saveCalibration,
} from "./evals/calibrate";
import { classify } from "./evals/client";
import { normalizeRunId } from "./evals/offline";
import { createReporter, EXIT_USAGE, parseJsonFlag } from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import {
	type LogFileWriter,
	openLogFileWriter,
	resolveLogFilePath,
} from "./lib/logs";
import { writeStdout } from "./lib/stdio";

const { args, json } = parseJsonFlag(process.argv.slice(2));
const reporter = createReporter({ json });
const root = resolveRootDir();
const logPath = resolveLogFilePath("rag-eval-calibrate.log");
const usage =
	"用法：bun run eval:rag:calibrate -- [--aggregate UUID,UUID,... | --dry-run] [--skip-upload | --reindex-failed] [--skip-smoke] [--with-fixtures] [--runs N] [--tag 标签] [--write-baseline 路径] [--json]";
let log: LogFileWriter | undefined;
function progress(message: string) {
	log?.write(`${message}\n`);
	reporter.info(message);
}
function fail(message: string, code: number): never {
	try {
		log?.write(`${message}\n`);
	} catch {
		reporter.warn("校准日志写入失败");
	}
	reporter.fail(message);
	if (code === EXIT_USAGE) reporter.info(usage);
	reporter.info(`校准日志：${log?.filePath ?? logPath}`);
	if (json)
		writeStdout(
			`${JSON.stringify({ ok: false, status: "failed", error: message })}\n`,
		);
	process.exit(code);
}
function parse() {
	try {
		const { values } = parseArgs({
			args,
			options: {
				aggregate: { type: "string" },
				"dry-run": { type: "boolean" },
				"skip-upload": { type: "boolean" },
				"reindex-failed": { type: "boolean" },
				"skip-smoke": { type: "boolean" },
				"with-fixtures": { type: "boolean" },
				runs: { type: "string" },
				tag: { type: "string" },
				"write-baseline": { type: "string" },
			},
		});
		if (values.aggregate !== undefined) {
			if (
				Object.keys(values).some(
					(key) => !["aggregate", "write-baseline"].includes(key),
				)
			)
				throw new Error();
			return {
				mode: "aggregate" as const,
				ids: values.aggregate.split(",").map(normalizeRunId),
				writeBaseline: calibrationOptions.shape.writeBaseline.parse(
					values["write-baseline"],
				),
			};
		}
		const options = calibrationOptions.parse({
			dryRun: values["dry-run"],
			skipUpload: values["skip-upload"],
			reindexFailed: values["reindex-failed"],
			skipSmoke: values["skip-smoke"],
			fixtures: values["with-fixtures"],
			runs: values.runs,
			tag: values.tag,
			writeBaseline: values["write-baseline"],
		});
		return { mode: "online" as const, options, ...calibrationConfig(root) };
	} catch {
		fail(
			"校准参数或本机配置无效，请核对回环地址、EVAL_LOCAL_ISOLATED=1、登录凭据、EVAL_CORPUS_DIR 和轮数",
			EXIT_USAGE,
		);
	}
}
function aggregate(ids: string[], writeBaseline?: string) {
	const result = saveCalibration(root, ids, writeBaseline);
	if (result.declared.topK === null || result.declared.minSimilarity === null)
		progress("存在未声明的检索参数，无法验证对应配置");
	return {
		ok: true,
		status: result.calibrated ? "calibrated" : "diagnostic",
		...result,
	};
}
async function run() {
	log = openLogFileWriter({ name: "rag-eval-calibrate", filePath: logPath });
	const parsed = parse();
	const result =
		parsed.mode === "aggregate"
			? aggregate(parsed.ids, parsed.writeBaseline)
			: await calibrate({ root, ...parsed, progress });
	if ("batch" in result) {
		progress(
			result.calibrated
				? "校准完成，已生成严格门禁可用基线"
				: "已生成诊断基线，不足三轮不能用于严格门禁",
		);
		progress(`报告批次 ${result.batch}`);
	} else progress("只读检查完成，未上传或调用模型");
	reporter.finish(result);
}
run().catch((error) =>
	fail(
		error instanceof CalibrationError
			? error.reason
			: `校准失败 ${classify(error)}，请检查原件、服务、索引与产物目录`,
		1,
	),
);
