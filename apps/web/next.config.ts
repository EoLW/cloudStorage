import { varlockNextConfigPlugin } from "@varlock/nextjs-integration/plugin";
import type { NextConfig } from "next";

const withVarlock = varlockNextConfigPlugin();

const nextConfig: NextConfig = {
	typedRoutes: true,
	// E2E 与健康检查默认走 127.0.0.1；Next dev 默认只信任 localhost，
	// 不加入这个来源会拦截 dev 资源的跨源请求，导致客户端 hydration 不执行。
	allowedDevOrigins: ["127.0.0.1"],
	reactCompiler: true,
	skipTrailingSlashRedirect: true,
	experimental: {
		proxyClientMaxBodySize: "256mb",
	},
};

export default withVarlock(nextConfig);
