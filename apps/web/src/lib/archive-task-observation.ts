export type ArchiveTaskObservationItem = {
	id: string;
	type: string;
	name: string;
	status: string;
	error?: string | null;
};

export type ArchiveTaskObservationState = {
	hasLoaded: boolean;
	statuses: ReadonlyMap<string, string>;
};

export type ArchiveTaskObservationEvent =
	| { kind: "toast-success"; message: string }
	| { kind: "toast-error"; message: string }
	| { kind: "invalidate-files" };

export function createArchiveTaskObservationState(): ArchiveTaskObservationState {
	return { hasLoaded: false, statuses: new Map() };
}

/**
 * 归档任务轮询观测归约：首次加载只记录既有任务；之后新出现或状态变化的
 * completed/failed 任务都产出提示（completed 额外刷新文件列表）。
 */
export function observeArchiveTasks(
	state: ArchiveTaskObservationState,
	items: readonly ArchiveTaskObservationItem[],
): {
	state: ArchiveTaskObservationState;
	events: ArchiveTaskObservationEvent[];
} {
	const firstLoad = !state.hasLoaded;
	const statuses = new Map(state.statuses);
	const events: ArchiveTaskObservationEvent[] = [];
	for (const item of items) {
		const before = statuses.get(item.id);
		statuses.set(item.id, item.status);
		if (firstLoad || before === item.status) continue;
		if (item.status === "completed") {
			events.push({
				kind: "toast-success",
				message: item.type === "zip" ? "压缩完成" : "解压完成",
			});
			events.push({ kind: "invalidate-files" });
		}
		if (item.status === "failed") {
			events.push({
				kind: "toast-error",
				message: `${item.name} 处理失败：${item.error ?? "未知错误"}`,
			});
		}
	}
	return { state: { hasLoaded: true, statuses }, events };
}
