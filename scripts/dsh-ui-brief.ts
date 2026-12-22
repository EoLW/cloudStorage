import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { brief, latestBackup, newRunId } from "./lib/acceptance";
import { acceptanceEnv } from "./lib/acceptance-env";
import { gitInfo } from "./lib/db-backup";
import { toolOptions } from "./lib/tool-options";

const { get, root, reporter, invalid } = toolOptions(
	"acceptance:dsh-brief",
	[],
	{ target: "Web 根地址", "backup-file": "备份路径", out: "输出文件" },
);
try {
	const { web } = acceptanceEnv(root, get("target"));
	const runId = newRunId();
	const out = resolve(
		root,
		get("out") ?? `test-results/acceptance/${runId}/dsh-exploratory-brief.md`,
	);
	const path = get("backup-file");
	const file = path ? resolve(root, path) : await latestBackup(root);
	await mkdir(dirname(out), { recursive: true });
	await writeFile(out, brief(runId, web, await gitInfo(root), file), "utf8");
	reporter.ok("已生成探索任务单", out);
	reporter.finish({
		ok: true,
		runId,
		target: web,
		out,
		backupFile: file ?? null,
	});
} catch (error) {
	if (
		get("target") &&
		error instanceof Error &&
		error.message.startsWith("请使用")
	)
		invalid(error.message);
	reporter.fail("任务单生成失败，请检查地址和输出路径");
	reporter.finish({ ok: false, error: "任务单生成失败" });
}
