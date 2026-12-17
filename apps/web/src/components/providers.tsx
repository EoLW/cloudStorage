"use client";

import { Toaster } from "@cloudstorage/ui/components/sonner";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { useEffect } from "react";

import { getQueryClient } from "@/utils/orpc";

import { RuntimeConfigProvider } from "./runtime-config-provider";
import { SessionProvider } from "./session-provider";
import { ThemeProvider } from "./theme-provider";

export default function Providers({
	apiUrl = "",
	children,
}: {
	apiUrl?: string;
	children: React.ReactNode;
}) {
	const queryClient = getQueryClient();

	// 供浏览器 E2E 判断客户端是否已完成 hydration：服务端渲染的按钮在
	// hydration 前点击会走原生表单提交（把密码带进 URL），测试必须等这个标记。
	useEffect(() => {
		document.documentElement.dataset.hydrated = "true";
		return () => {
			delete document.documentElement.dataset.hydrated;
		};
	}, []);

	return (
		<RuntimeConfigProvider apiUrl={apiUrl}>
			<ThemeProvider
				attribute={["class", "data-theme"]}
				defaultTheme="system"
				enableSystem
				disableTransitionOnChange
			>
				<QueryClientProvider client={queryClient}>
					<SessionProvider>{children}</SessionProvider>
					<ReactQueryDevtools buttonPosition="bottom-left" />
				</QueryClientProvider>
				<Toaster richColors position="top-center" />
			</ThemeProvider>
		</RuntimeConfigProvider>
	);
}
