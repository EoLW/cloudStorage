"use client";

import { Toaster } from "@cloudstorage/ui/components/sonner";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";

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
					<ReactQueryDevtools />
				</QueryClientProvider>
				<Toaster richColors position="top-center" />
			</ThemeProvider>
		</RuntimeConfigProvider>
	);
}
