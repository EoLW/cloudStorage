"use client";

import {
	createContext,
	use,
	useInsertionEffect,
	useSyncExternalStore,
} from "react";

import {
	getRuntimeApiUrl,
	hasInitializedRuntimeApiUrl,
	normalizeConfiguredApiUrl,
	resolveClientApiBaseUrl,
	resolveMcpEndpoint,
	resolveWebdavEndpoint,
	setRuntimeApiUrl,
	subscribeRuntimeConfig,
} from "@/lib/runtime-config";

const RuntimeConfigContext = createContext<string>("");

export function RuntimeConfigProvider({
	apiUrl,
	children,
}: {
	apiUrl: string;
	children: React.ReactNode;
}) {
	const normalizedApiUrl = normalizeConfiguredApiUrl(apiUrl);

	// 必须在子组件的 useLayoutEffect / useEffect（例如 SessionProvider 查询）之前写入模块级配置。
	useInsertionEffect(() => {
		setRuntimeApiUrl(normalizedApiUrl);
	}, [normalizedApiUrl]);

	return (
		<RuntimeConfigContext value={normalizedApiUrl}>
			{children}
		</RuntimeConfigContext>
	);
}

function useRuntimeEndpoint(resolve: (apiUrl: string) => string): string {
	const contextApiUrl = use(RuntimeConfigContext);
	return useSyncExternalStore(
		subscribeRuntimeConfig,
		() =>
			resolve(
				hasInitializedRuntimeApiUrl() ? getRuntimeApiUrl() : contextApiUrl,
			),
		() => resolve(contextApiUrl),
	);
}

export function useApiBaseUrl(): string {
	return useRuntimeEndpoint(resolveClientApiBaseUrl);
}

export function useWebdavEndpoint(): string {
	return useRuntimeEndpoint(resolveWebdavEndpoint);
}

export function useMcpEndpoint(): string {
	return useRuntimeEndpoint(resolveMcpEndpoint);
}
