import { resolve } from "node:path";
import {
	checkArchive,
	databaseConfig,
	detectDriver,
	driverOptions,
	latestArchive,
	restoreCommand,
	runPgRestore,
	validateDriverOptions,
} from "./lib/db-backup";
import { toolOptions } from "./lib/tool-options";

const { root, get, has, invalid, reporter } = toolOptions(
	"db:restore",
	["latest", "yes", "skip-hash-check", "dry-run"],
	{ file: "归档文件", dir: "目录", ...driverOptions },
);
validateDriverOptions(get, invalid);
if (has("file") === has("latest"))
	invalid("请指定 --file 或 --latest，两者只能选一个");
try {
	const config = databaseConfig(root, get);
	const file = has("latest")
		? await latestArchive(config, true)
		: resolve(root, get("file") ?? "");
	if (!file) throw new Error("备份目录中没有归档");
	const driver = await detectDriver(config, get("driver"), true);
	const info = await checkArchive(config, driver, file, has("skip-hash-check"));
	const command = restoreCommand(
		file,
		driver,
		info.dockerContainer,
		has("skip-hash-check"),
	);
	reporter.info(`恢复前检查 ${JSON.stringify(info)}`);
	if (has("dry-run"))
		reporter.finish({ ok: true, dryRun: true, ...info, command });
	if (!has("yes"))
		invalid(
			"恢复将覆盖目标数据库。已验证 " +
				JSON.stringify(info) +
				"，确认后运行 " +
				command,
		);
	await runPgRestore(config, driver, file);
	reporter.ok("已恢复数据库", config.database);
	reporter.finish({ ok: true, ...info });
} catch (error) {
	const message = error instanceof Error ? error.message : "数据库恢复失败";
	reporter.fail(message);
	reporter.finish({ ok: false, error: message });
}
