import "@fontsource-variable/noto-sans-sc";
import "@fontsource-variable/jetbrains-mono";

import type { Metadata, Viewport } from "next";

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

export default function RootLayout({
	children,
}: Readonly<{
	children: React.ReactNode;
}>) {
	return (
		<html lang="zh-CN" suppressHydrationWarning>
			<body className="bg-background text-foreground min-h-svh antialiased">
				<Providers>{children}</Providers>
			</body>
		</html>
	);
}
