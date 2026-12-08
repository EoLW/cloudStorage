import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";

import type { Metadata, Viewport } from "next";
import { connection } from "next/server";

import "../index.css";
import Providers from "@/components/providers";

export const metadata: Metadata = {
	title: {
		default: "私人云盘",
		template: "%s · 私人云盘",
	},
	description:
		"管理员共同维护的单租户私人云盘，支持文件管理、预览、分享与 WebDAV。",
	robots: {
		index: false,
		follow: false,
	},
};

export const viewport: Viewport = {
	themeColor: [
		{ media: "(prefers-color-scheme: light)", color: "#f7f6f3" },
		{ media: "(prefers-color-scheme: dark)", color: "#1c1b18" },
	],
};

export default async function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	// 中止预渲染，确保每次请求按当前运行环境动态读取 API_URL。
	await connection();
	const apiUrl = (process.env.API_URL ?? "").trim();

	return (
		<html lang="zh-CN" suppressHydrationWarning>
			<body className="bg-background text-foreground min-h-svh antialiased">
				<Providers apiUrl={apiUrl}>{children}</Providers>
			</body>
		</html>
	);
}
