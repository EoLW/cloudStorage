import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openLogFileWriter, resolveLogFilePath } from "../lib/logs";
import type { Transport } from "./client";
import type { Config, Options } from "./config";
import { type Baseline, summarize } from "./gate";
import { saveReport } from "./report";
import { counts, execute, plan } from "./runner";

type Evaluation = {
	root: string;
	options: Options;
	config: Config;
	baseline?: Baseline;
	transport?: Transport;
	progress: (message: string) => void;
};

// 两个 CLI 共用入口。仅在内存中传递配置，落盘时分别写公开投影和私密明细。
export async function evaluate({
	root,
	options,
	config,
	baseline,
	transport,
	progress,
}: Evaluation) {
	const runId = randomUUID();
	const base = join(root, "test-results", "rag-eval");
	const privateDir = options.saveRaw ? join(base, "private", runId) : undefined;
	const results = plan(options, config);
	progress(`执行计划 ${JSON.stringify(counts(results))}`);
	if (options.check)
		progress("认证预检会登录、写入审计日志并登出，不调用模型。");
	const { failures, corpusRootId, faultDetails, nodeMap } = await execute(
		options,
		config,
		results,
		privateDir,
		transport,
		progress,
	);
	const summary = summarize(options, config, results, failures, baseline);
	if (privateDir) {
		writeFileSync(
			join(privateDir, "raw.json"),
			JSON.stringify(
				{ version: 1, runId, results, failures, faultDetails, nodeMap },
				null,
				2,
			),
			{ mode: 0o600 },
		);
		if (faultDetails?.length) {
			const log = openLogFileWriter({
				name: "rag-eval",
				filePath: resolveLogFilePath("rag-eval.log"),
			});
			for (const fault of faultDetails) log.write(`${JSON.stringify(fault)}\n`);
		}
	}
	saveReport(join(base, "ci", runId), summary);
	progress(
		`${summary.status} ${JSON.stringify(summary.counts)} 硬门禁 ${JSON.stringify(summary.hard)} 软门禁告警 ${JSON.stringify(summary.warnings)}`,
	);
	return { runId, summary, corpusRootId };
}
