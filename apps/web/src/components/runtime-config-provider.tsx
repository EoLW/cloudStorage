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

export function useApiBaseUrl(): string {
	const contextApiUrl = use(RuntimeConfigContext);
	return useSyncExternalStore(
		subscribeRuntimeConfig,
		() => {
			const configured = hasInitializedRuntimeApiUrl()
				? getRuntimeApiUrl()
				: contextApiUrl;
			return resolveClientApiBaseUrl(
				configured,
				typeof window !== "undefined" ? window.location.origin : undefined,
			);
		},
		() => resolveClientApiBaseUrl(contextApiUrl),
	);
}

export function useWebdavEndpoint(): string {
	const contextApiUrl = use(RuntimeConfigContext);
	return useSyncExternalStore(
		subscribeRuntimeConfig,
		() => {
			const configured = hasInitializedRuntimeApiUrl()
				? getRuntimeApiUrl()
				: contextApiUrl;
			return resolveWebdavEndpoint(
				configured,
				typeof window !== "undefined" ? window.location.origin : undefined,
			);
		},
		() => resolveWebdavEndpoint(contextApiUrl),
	);
}
