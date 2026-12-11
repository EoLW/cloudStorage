import { runSmokeCommand, type SmokeConfig } from "./lib/smoke";

/**
 * 功能冒烟：先打印前置条件，再运行底层 `apps/server/tests/feature-smoke.ts`。
 *
 * 默认连接本地开发入口 http://127.0.0.1:3000，可用 BASE_URL 覆盖；
 * 账号凭据用 SMOKE_USERNAME / SMOKE_PASSWORD 覆盖。冒烟会创建并删除测试数据，
 * 禁止对生产环境运行。前置条件检查可用 `--check-only`，不执行冒烟。
 */

const CONFIG: SmokeConfig = {
	command: "smoke",
	label: "功能冒烟",
	script: "apps/server/tests/feature-smoke.ts",
	accountEnv: ["SMOKE_USERNAME", "SMOKE_PASSWORD"],
	dataWarning:
		"会创建并删除测试文件夹/文件、分享、WebDAV 凭据与管理员邀请；请勿对生产环境运行。",
};

await runSmokeCommand(CONFIG);
