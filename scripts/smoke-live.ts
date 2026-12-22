import { runSmokeCommand, type SmokeConfig } from "./lib/smoke";

/**
 * 实机冒烟：先打印前置条件，再运行底层 `apps/server/tests/live-smoke.ts`。
 *
 * 默认连接本地开发入口 http://127.0.0.1:3000，可用 BASE_URL 覆盖；
 * 账号密码用 SMOKE_OLD_PASSWORD / SMOKE_NEW_PASSWORD 覆盖。首次登录要求改密时，
 * 实机冒烟会修改创始人密码并创建测试数据，禁止对生产环境运行。
 */

const CONFIG: SmokeConfig = {
	command: "smoke:live",
	label: "实机冒烟",
	script: "apps/server/tests/live-smoke.ts",
	accountEnv: ["SMOKE_USERNAME", "SMOKE_OLD_PASSWORD", "SMOKE_NEW_PASSWORD"],
	dataWarning:
		"会在创始人账号下创建并删除测试文件夹/文件/分享/WebDAV 凭据；首次登录要求改密时会修改创始人密码，请勿对生产环境运行。",
};

await runSmokeCommand(CONFIG);
