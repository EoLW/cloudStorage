// 先处理整行认证头与带引号的值，再合并换行，避免多段 Cookie 或空格后的机密残留。
export function redact(text: string, limit: number, secrets: string[] = []) {
	let safe = text
		.replace(
			/\b((?:set-)?cookie|(?:proxy-)?authorization)["']?\s*[:=][^\r\n]*/gi,
			"$1: [REDACTED]",
		)
		.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
		.replace(/(\w+:\/\/)[^\s/?#]*@/gi, "$1[REDACTED]@")
		.replace(/(\w+:\/\/[^\s?#]+)[?#]\S*/gi, "$1?[REDACTED]")
		.replace(
			/\b((?:x[-_])?api[-_]?key(?:encrypted)?|(?:access[-_]?|refresh[-_]?|session[-_]?)?token|secret|password|passwd|credential|key)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
			"$1=[REDACTED]",
		)
		.replace(/\bsk-[a-z0-9_-]+/gi, "sk-[REDACTED]")
		.replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED]");
	for (const secret of secrets)
		if (secret) safe = safe.replaceAll(secret, "[REDACTED]");
	safe = safe.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
	return safe.length > limit ? `${safe.slice(0, limit - 1)}…` : safe;
}
