export function sharePageUrl(token: string) {
	return `${typeof window === "undefined" ? "" : window.location.origin}/s/${token}`;
}

export function resolveSharePageUrl(
	urlOrPath: string | null | undefined,
	token?: string,
): string {
	const value = urlOrPath?.trim() ?? "";
	if (value.startsWith("http://") || value.startsWith("https://")) {
		return value;
	}
	if (value.startsWith("/")) {
		const origin = typeof window === "undefined" ? "" : window.location.origin;
		return `${origin}${value}`;
	}
	return token ? sharePageUrl(token) : "";
}
