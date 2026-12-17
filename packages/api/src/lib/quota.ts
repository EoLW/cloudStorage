export type QuotaEvaluation = {
	ok: boolean;
	message: string;
};

export function evaluateQuota(input: {
	size: number;
	largestFileBytes?: number;
	usedBytes: number;
	systemQuotaBytes: number | null;
	connectionQuotaBytes?: number | null;
	connectionUsedBytes?: number;
	maxFileSizeBytes?: number | null;
}): QuotaEvaluation {
	if (input.size < 0 || !Number.isFinite(input.size)) {
		return { ok: false, message: "文件大小不合法" };
	}
	if (
		input.maxFileSizeBytes !== null &&
		input.maxFileSizeBytes !== undefined &&
		(input.largestFileBytes ?? input.size) > input.maxFileSizeBytes
	) {
		return { ok: false, message: "文件大小超过系统限制" };
	}
	if (
		input.systemQuotaBytes !== null &&
		input.usedBytes + input.size > input.systemQuotaBytes
	) {
		return { ok: false, message: "存储空间不足" };
	}
	if (
		input.connectionQuotaBytes !== null &&
		input.connectionQuotaBytes !== undefined &&
		(input.connectionUsedBytes ?? 0) + input.size > input.connectionQuotaBytes
	) {
		return { ok: false, message: "存储空间不足" };
	}
	return { ok: true, message: "配额充足" };
}
