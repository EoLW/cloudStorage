import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
	type ArchiveTaskObservationEvent,
	type ArchiveTaskObservationItem,
	type ArchiveTaskObservationState,
	createArchiveTaskObservationState,
	observeArchiveTasks,
} from "../src/lib/archive-task-observation";

function expectedObservation(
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
		const previous = statuses.get(item.id);
		statuses.set(item.id, item.status);
		if (firstLoad || previous === item.status) continue;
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

const itemArbitrary = fc.record({
	id: fc.constantFrom("a", "b", "c", "d"),
	type: fc.constantFrom("zip", "extract"),
	name: fc.string({ maxLength: 12 }),
	status: fc.constantFrom(
		"queued",
		"running",
		"completed",
		"failed",
		"paused",
		"cancelled",
	),
	error: fc.option(fc.string({ maxLength: 12 }), { nil: null }),
});

const itemsArbitrary = fc.uniqueArray(itemArbitrary, {
	selector: (item) => item.id,
	maxLength: 4,
});

const stepArbitrary = fc.oneof(fc.constant(undefined), itemsArbitrary);

function snapshot(state: ArchiveTaskObservationState): [string, string][] {
	return [...state.statuses.entries()].sort(([left], [right]) =>
		left.localeCompare(right),
	);
}

describe("归档任务观测属性", () => {
	it("任意观测序列的提示/刷新事件与首次加载及状态迁移规则一致，且不修改入参状态", () => {
		fc.assert(
			fc.property(fc.array(stepArbitrary, { maxLength: 8 }), (steps) => {
				let state = createArchiveTaskObservationState();
				for (const step of steps) {
					if (step === undefined) continue;
					const beforeStatuses = snapshot(state);
					const expected = expectedObservation(state, step);
					const actual = observeArchiveTasks(state, step);
					expect(actual.events).toEqual(expected.events);
					expect(actual.state.hasLoaded).toBe(expected.state.hasLoaded);
					expect(snapshot(actual.state)).toEqual(snapshot(expected.state));
					expect(snapshot(state)).toEqual(beforeStatuses);
					state = actual.state;
				}
			}),
			{ numRuns: 200 },
		);
	});

	it("首次加载静默；之后新出现且首次观测即 completed/failed 的任务仍提示并刷新", () => {
		fc.assert(
			fc.property(
				itemsArbitrary,
				fc.constantFrom("zip", "extract"),
				fc.constantFrom("completed", "failed"),
				fc.string({ maxLength: 12 }),
				fc.option(fc.string({ maxLength: 12 }), { nil: null }),
				(initialItems, type, status, name, error) => {
					const initial = observeArchiveTasks(
						createArchiveTaskObservationState(),
						initialItems,
					);
					expect(initial.events).toEqual([]);

					const nextItems: ArchiveTaskObservationItem[] = [
						...initialItems,
						{ id: "new-task", type, name, status, error },
					];
					const next = observeArchiveTasks(initial.state, nextItems);
					if (status === "completed") {
						expect(next.events).toEqual([
							{
								kind: "toast-success",
								message: type === "zip" ? "压缩完成" : "解压完成",
							},
							{ kind: "invalidate-files" },
						]);
					} else {
						expect(next.events).toEqual([
							{
								kind: "toast-error",
								message: `${name} 处理失败：${error ?? "未知错误"}`,
							},
						]);
					}
				},
			),
			{ numRuns: 100 },
		);
	});

	it("相同任务状态未变化时不重复提示或刷新", () => {
		fc.assert(
			fc.property(itemsArbitrary, (items) => {
				const first = observeArchiveTasks(
					createArchiveTaskObservationState(),
					items,
				);
				expect(first.events).toEqual([]);
				const second = observeArchiveTasks(first.state, items);
				expect(second.events).toEqual([]);
			}),
			{ numRuns: 100 },
		);
	});
});
