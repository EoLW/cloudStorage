export function normalizeConfiguredApiUrl(raw?: string | null): string {
	return (raw ?? "").trim().replace(/\/+$/, "");
}

export function resolveClientApiBaseUrl(
	configuredApiUrl: string,
	origin?: string,
): string {
	const normalized = normalizeConfiguredApiUrl(configuredApiUrl);
	const resolvedOrigin = (
		origin ?? (typeof window !== "undefined" ? window.location.origin : "")
	)
		.trim()
		.replace(/\/+$/, "");

	if (normalized) {
		if (normalized.startsWith("/") && resolvedOrigin) {
			return `${resolvedOrigin}${normalized}`;
		}
		return normalized;
	}

	if (resolvedOrigin) {
		return `${resolvedOrigin}/api`;
	}

	return "/api";
}

export function resolveWebdavEndpoint(
	configuredApiUrl: string,
	origin?: string,
): string {
	const normalized = normalizeConfiguredApiUrl(configuredApiUrl);
	const resolvedOrigin = (
		origin ?? (typeof window !== "undefined" ? window.location.origin : "")
	)
		.trim()
		.replace(/\/+$/, "");

	if (normalized) {
		if (normalized.startsWith("/") && resolvedOrigin) {
			return `${resolvedOrigin}${normalized}/webdav`;
		}
		return `${normalized}/webdav`;
	}

	if (resolvedOrigin) {
		return `${resolvedOrigin}/webdav`;
	}

	return "/webdav";
}

let runtimeApiUrl = "";
let runtimeApiUrlInitialized = false;
const listeners = new Set<() => void>();

export function setRuntimeApiUrl(apiUrl: string): void {
	const normalized = normalizeConfiguredApiUrl(apiUrl);
	const changed = !runtimeApiUrlInitialized || runtimeApiUrl !== normalized;
	runtimeApiUrl = normalized;
	runtimeApiUrlInitialized = true;
	if (!changed) {
		return;
	}
	for (const listener of listeners) {
		listener();
	}
}

export function getRuntimeApiUrl(): string {
	return runtimeApiUrl;
}

export function hasInitializedRuntimeApiUrl(): boolean {
	return runtimeApiUrlInitialized;
}

export function getApiBaseUrl(): string {
	return resolveClientApiBaseUrl(runtimeApiUrl);
}

export function subscribeRuntimeConfig(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function resetRuntimeConfigForTests(): void {
	runtimeApiUrl = "";
	runtimeApiUrlInitialized = false;
	listeners.clear();
}
