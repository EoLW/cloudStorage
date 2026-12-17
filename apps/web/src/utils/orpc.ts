import type { AppRouter } from "@cloudstorage/api/routers/index";
import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import {
	environmentManager,
	QueryCache,
	QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";

import { resolveApiInternalUrl } from "@/lib/api-proxy";
import {
	getApiBaseUrl,
	getRuntimeApiUrl,
	normalizeConfiguredApiUrl,
} from "@/lib/runtime-config";

export function createQueryClient() {
	return new QueryClient({
		queryCache: new QueryCache({
			onError: (error, query) => {
				if (query.meta?.inlineError) return;
				toast.error(`Error: ${error.message}`, {
					action: {
						label: "retry",
						onClick: () => {
							query.invalidate();
						},
					},
				});
			},
		}),
	});
}

let browserQueryClient: QueryClient | undefined;

export function getQueryClient() {
	if (environmentManager.isServer()) {
		return createQueryClient();
	}

	browserQueryClient ??= createQueryClient();
	return browserQueryClient;
}

export const link = new RPCLink({
	url: () => {
		if (typeof window === "undefined") {
			const configured =
				getRuntimeApiUrl() ||
				normalizeConfiguredApiUrl(
					typeof process !== "undefined" ? process.env.API_URL : "",
				);
			if (
				configured.startsWith("http://") ||
				configured.startsWith("https://")
			) {
				return `${configured}/rpc`;
			}
			return `${resolveApiInternalUrl()}/rpc`;
		}
		return `${getApiBaseUrl()}/rpc`;
	},
	fetch(url, options) {
		return fetch(url, {
			...options,
			credentials: "include",
		});
	},
	headers: async () => {
		if (typeof window !== "undefined") {
			return {};
		}

		const { headers } = await import("next/headers");
		return Object.fromEntries(await headers());
	},
});

export const client: RouterClient<AppRouter> = createORPCClient(link);

export const orpc = createTanstackQueryUtils(client);
