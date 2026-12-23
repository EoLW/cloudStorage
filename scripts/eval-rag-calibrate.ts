import { parseArgs } from "node:util";
import {
	CalibrationError,
	calibrate,
	calibrationConfig,
	calibrationOptions,
} from "./evals/calibrate";
import { classify } from "./evals/client";
import { createReporter, EXIT_USAGE, parseJsonFlag } from "./lib/cli";
import { resolveRootDir } from "./lib/env";
import {
	type LogFileWriter,
	openLogFileWriter,
	resolveLogFilePath,
} from "./lib/logs";

const { args, json } = parseJsonFlag(process.argv.slice(2));
const reporter = createReporter({ json });
const root = resolveRootDir();
const logPath = resolveLogFilePath("rag-eval-calibrate.log");
const usage =
	"用法：bun run eval:rag:calibrate -- [--dry-run] [--skip-upload] [--skip-smoke] [--with-fixtures] [--runs N] [--tag 标签] [--write-baseline 路径] [--json]";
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
		process.stdout.write(
			`${JSON.stringify({ ok: false, status: "failed", error: message })}\n`,
		);
	process.exit(code);
}
function parse() {
	try {
		const { values } = parseArgs({
			args,
			options: {
				"dry-run": { type: "boolean" },
				"skip-upload": { type: "boolean" },
				"skip-smoke": { type: "boolean" },
				"with-fixtures": { type: "boolean" },
				runs: { type: "string" },
				tag: { type: "string" },
				"write-baseline": { type: "string" },
			},
		});
		const options = calibrationOptions.parse({
			dryRun: values["dry-run"],
			skipUpload: values["skip-upload"],
			skipSmoke: values["skip-smoke"],
			fixtures: values["with-fixtures"],
			runs: values.runs,
			tag: values.tag,
			writeBaseline: values["write-baseline"],
		});
		return { options, ...calibrationConfig(root) };
	} catch {
		fail(
			"校准参数或本机配置无效，请核对回环地址、EVAL_LOCAL_ISOLATED=1、登录凭据、EVAL_CORPUS_DIR 和轮数",
			EXIT_USAGE,
		);
	}
}
async function run() {
	log = openLogFileWriter({ name: "rag-eval-calibrate", filePath: logPath });
	const result = await calibrate({ root, ...parse(), progress });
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
