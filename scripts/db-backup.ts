import {
	backupPath,
	createBackup,
	databaseConfig,
	detectDriver,
	driverOptions,
	gitInfo,
	rotate,
	summary,
	validateDriverOptions,
} from "./lib/db-backup";
import { toolOptions } from "./lib/tool-options";

const { root, get, has, invalid, reporter } = toolOptions(
	"db:backup",
	["skip-verify", "dry-run"],
	{
		dir: "目录",
		label: "标签，默认 manual",
		keep: "保留份数，默认 10，0 不清理",
		...driverOptions,
	},
);
validateDriverOptions(get, invalid);
const keep = Number(get("keep") ?? 10);
if (!/^\d+$/.test(get("keep") ?? "10") || !Number.isSafeInteger(keep))
	invalid("--keep 必须是非负整数");
try {
	const config = databaseConfig(root, get);
	const driver = await detectDriver(config, get("driver"));
	const plan = backupPath(config, get("label") ?? "manual", new Date());
	const git = await gitInfo(root);
	const details = { ...summary(config, driver), ...plan, ...git };
	reporter.info(`备份计划 ${JSON.stringify(details)}`);
	if (has("dry-run"))
		reporter.finish({
			ok: true,
			dryRun: true,
			...details,
			keep,
			verify: !has("skip-verify"),
		});
	const manifest = await createBackup(
		config,
		driver,
		plan,
		git,
		!has("skip-verify"),
	);
	await rotate(config, plan.file, keep);
	reporter.ok("备份完成", JSON.stringify(manifest));
	reporter.finish({ ok: true, ...manifest });
} catch (error) {
	const message = error instanceof Error ? error.message : "数据库备份失败";
	reporter.fail(message);
	reporter.finish({ ok: false, error: message });
}
