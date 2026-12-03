const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

export function formatBytes(bytes: number, fractionDigits = 1): string {
	if (!Number.isFinite(bytes) || bytes <= 0) {
		return "0 B";
	}
	const exponent = Math.min(
		Math.floor(Math.log(bytes) / Math.log(1024)),
		BYTE_UNITS.length - 1,
	);
	const value = bytes / 1024 ** exponent;
	const digits = exponent === 0 ? 0 : value >= 100 ? 0 : fractionDigits;
	return `${value.toFixed(digits)} ${BYTE_UNITS[exponent]}`;
}

export function formatSpeed(bytesPerSecond: number): string {
	if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) {
		return "—";
	}
	return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds <= 0) {
		return "—";
	}
	if (seconds < 60) {
		return `${Math.ceil(seconds)} 秒`;
	}
	const minutes = Math.floor(seconds / 60);
	const rest = Math.round(seconds % 60);
	if (minutes < 60) {
		return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
	}
	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes % 60;
	return restMinutes > 0 ? `${hours} 小时 ${restMinutes} 分` : `${hours} 小时`;
}

export function formatEta(
	remainingBytes: number,
	bytesPerSecond: number,
): string {
	if (bytesPerSecond <= 0) {
		return "—";
	}
	return formatDuration(remainingBytes / bytesPerSecond);
}

const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", {
	year: "numeric",
	month: "2-digit",
	day: "2-digit",
	hour: "2-digit",
	minute: "2-digit",
});

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
	year: "numeric",
	month: "short",
	day: "numeric",
});

export function formatDateTime(
	value: string | number | Date | null | undefined,
): string {
	if (!value) {
		return "—";
	}
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) {
		return "—";
	}
	return dateTimeFormatter.format(date);
}

export function formatDate(
	value: string | number | Date | null | undefined,
): string {
	if (!value) {
		return "—";
	}
	const date = value instanceof Date ? value : new Date(value);
	if (Number.isNaN(date.getTime())) {
		return "—";
	}
	return dateFormatter.format(date);
}

const relativeFormatter = new Intl.RelativeTimeFormat("zh-CN", {
	numeric: "auto",
});

export function formatRelativeTime(value: string | null | undefined): string {
	if (!value) {
		return "—";
	}
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		return "—";
	}
	const diffSeconds = (date.getTime() - Date.now()) / 1000;
	const abs = Math.abs(diffSeconds);
	if (abs < 60) {
		return relativeFormatter.format(Math.round(diffSeconds), "second");
	}
	if (abs < 3600) {
		return relativeFormatter.format(Math.round(diffSeconds / 60), "minute");
	}
	if (abs < 86400) {
		return relativeFormatter.format(Math.round(diffSeconds / 3600), "hour");
	}
	if (abs < 86400 * 30) {
		return relativeFormatter.format(Math.round(diffSeconds / 86400), "day");
	}
	if (abs < 86400 * 365) {
		return relativeFormatter.format(
			Math.round(diffSeconds / (86400 * 30)),
			"month",
		);
	}
	return relativeFormatter.format(
		Math.round(diffSeconds / (86400 * 365)),
		"year",
	);
}

export function daysUntil(value: string | null | undefined): number | null {
	if (!value) {
		return null;
	}
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		return null;
	}
	return Math.max(0, Math.ceil((date.getTime() - Date.now()) / 86400000));
}

export function formatPercent(value: number): string {
	if (!Number.isFinite(value)) {
		return "0%";
	}
	return `${Math.min(100, Math.max(0, Math.round(value)))}%`;
}

export function initialsOf(name: string | null | undefined): string {
	const value = (name ?? "").trim();
	if (!value) {
		return "?";
	}
	const first = Array.from(value)[0];
	return first ? first.toUpperCase() : "?";
}

export function fileExtensionOf(name: string): string {
	const index = name.lastIndexOf(".");
	if (index <= 0 || index === name.length - 1) {
		return "";
	}
	return name.slice(index + 1).toLowerCase();
}

export function baseNameOf(path: string): string {
	const normalized = path.replace(/\\/g, "/");
	const index = normalized.lastIndexOf("/");
	return index >= 0 ? normalized.slice(index + 1) : normalized;
}
