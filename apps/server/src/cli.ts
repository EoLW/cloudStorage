import prompts from "prompts";
import yargs from "yargs";
import { hideBin } from "yargs/helpers";

import {
	type PromptQuestion,
	runAdminPassword,
	runDoctor,
	runInstall,
	runMigrate,
} from "./installer";

async function cliPrompter(
	questions: PromptQuestion[],
): Promise<Record<string, unknown>> {
	return (await prompts(questions, {
		onCancel: () => {
			throw new Error("已取消交互输入");
		},
	})) as Record<string, unknown>;
}

async function main(): Promise<void> {
	await yargs(hideBin(process.argv))
		.scriptName("cloudstorage")
		.usage("$0 <command>")
		.command(
			"install",
			"检查环境、安装依赖、校验数据库与 Redis、生成配置并初始化实例",
			(builder) =>
				builder
					.option("yes", {
						type: "boolean",
						default: false,
						describe: "使用默认值非交互安装",
					})
					.option("skip-install", {
						type: "boolean",
						default: false,
						describe: "跳过 bun install",
					}),
			async (argv) => {
				await runInstall(
					{
						yes: Boolean(argv.yes),
						skipInstall: Boolean(argv.skipInstall),
					},
					{ prompter: cliPrompter },
				);
			},
		)
		.command(
			"admin:password <username>",
			"重置指定管理员的密码",
			(builder) =>
				builder
					.positional("username", { type: "string", demandOption: true })
					.option("password", {
						type: "string",
						describe: "非交互模式下直接传入新密码",
					}),
			async (argv) => {
				await runAdminPassword(
					String(argv.username),
					{ password: argv.password },
					{ prompter: cliPrompter },
				);
			},
		)
		.command(
			"doctor",
			"检查数据库、Redis、存储与创始人状态",
			() => undefined,
			async () => {
				const report = await runDoctor();
				if (!report.ok) {
					process.exitCode = 1;
				}
			},
		)
		.command(
			"migrate",
			"执行数据库迁移",
			() => undefined,
			async () => {
				await runMigrate();
			},
		)
		.demandCommand(1, "请指定命令：install、admin:password、doctor 或 migrate")
		.strict()
		.help()
		.fail((msg, err) => {
			if (err) {
				console.error(`[setup] 失败：${err.message}`);
			} else if (msg) {
				console.error(`[setup] 参数错误：${msg}`);
			}
			process.exit(1);
		})
		.parseAsync();
}

void main().catch((error: unknown) => {
	const message = error instanceof Error ? error.message : String(error);
	console.error(`[setup] 失败：${message}`);
	process.exit(1);
});
