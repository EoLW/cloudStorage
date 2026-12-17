import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { QueryClient } from "@tanstack/react-query";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
	AI_CONFIG_MUTATION_INVALIDATE_KEYS,
	invalidateAiConfigCaches,
} from "../src/lib/ai-config-cache";
import {
	ALLOWED_UI_ICON_SIZE_CLASSES,
	resolveAiIndexBadgePresentation,
} from "../src/lib/ai-index-badge-presentation";
import {
	INITIAL_AI_CHAT_STAGE_MESSAGE,
	refreshAiSessionAfterStream,
} from "../src/lib/ai-session-refresh";
import type { AiNodeIndexStatus } from "../src/lib/api-types";

type AiIndexStatus = AiNodeIndexStatus["status"];

const WEB_SRC_DIR = resolve(import.meta.dirname, "../src");
const TRAILING_ELLIPSIS_RE = /(\.{3}|…)\s*$/;

interface FakeSessionDetail {
	id: string;
	messages: Array<{
		id: string;
		role: "user" | "assistant";
		status: "completed" | "aborted" | "refused" | "error";
		content: string;
	}>;
}

function createDeferred<T>() {
	let resolvePromise!: (value: T) => void;
	let rejectPromise!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolvePromise = res;
		rejectPromise = rej;
	});
	return { promise, resolve: resolvePromise, reject: rejectPromise };
}

describe("Phase 1 AI RAG 前端缺陷回归属性测试", () => {
	it("缺陷 3：SSE 结束后 cancelQueries + staleTime:0 强制拉取，绝不被早发空查询晚到覆盖", async () => {
		const messageArb = fc.record({
			id: fc.uuid(),
			role: fc.constantFrom<"user" | "assistant">("user", "assistant"),
			status: fc.constantFrom<"completed" | "aborted" | "refused" | "error">(
				"completed",
				"aborted",
				"refused",
				"error",
			),
			content: fc
				.string({ minLength: 1, maxLength: 40 })
				.filter((s) => s.trim().length > 0),
		});

		const persistedMessagesArb = fc.array(messageArb, {
			minLength: 1,
			maxLength: 8,
		});

		await fc.assert(
			fc.asyncProperty(
				fc.stringMatching(/^sess_[a-z0-9]{4,12}$/),
				fc.array(messageArb, { maxLength: 3 }),
				persistedMessagesArb,
				fc.constantFrom<
					"early-before-cancel" | "early-during-fresh" | "early-after-fresh"
				>("early-before-cancel", "early-during-fresh", "early-after-fresh"),
				async (sessionId, staleMessages, persistedMessages, interleave) => {
					const queryClient = new QueryClient({
						defaultOptions: {
							queries: {
								retry: false,
								staleTime: 30_000,
							},
						},
					});

					const staleResult: FakeSessionDetail = {
						id: sessionId,
						messages: staleMessages,
					};
					const freshResult: FakeSessionDetail = {
						id: sessionId,
						messages: persistedMessages,
					};

					const earlyDeferred = createDeferred<FakeSessionDetail>();
					const freshDeferred = createDeferred<FakeSessionDetail>();

					// 模拟 SSE 早发 session 事件时，React Query 发起的旧 getSession 查询（在途）
					const earlyFetchPromise = queryClient
						.fetchQuery({
							queryKey: ["ai", "session", sessionId],
							queryFn: () => earlyDeferred.promise,
							staleTime: 30_000,
						})
						.catch(() => undefined);

					if (interleave === "early-before-cancel") {
						earlyDeferred.resolve(staleResult);
						await earlyFetchPromise;
					}

					let freshStarted = false;
					const refreshPromise = refreshAiSessionAfterStream(
						queryClient,
						sessionId,
						() => {
							freshStarted = true;
							return freshDeferred.promise;
						},
					);

					// 让 cancelQueries 完成并启动新拉取
					await Promise.resolve();
					await Promise.resolve();

					if (interleave === "early-during-fresh") {
						earlyDeferred.resolve(staleResult);
						await earlyFetchPromise;
					}

					freshDeferred.resolve(freshResult);
					const refreshed = await refreshPromise;

					if (interleave === "early-after-fresh") {
						earlyDeferred.resolve(staleResult);
						await earlyFetchPromise;
					}

					expect(freshStarted).toBe(true);
					expect(refreshed).toEqual(freshResult);
					expect(
						queryClient.getQueryData<FakeSessionDetail>([
							"ai",
							"session",
							sessionId,
						]),
					).toEqual(freshResult);

					queryClient.clear();
				},
			),
			{ numRuns: 100 },
		);
	});

	it("缺陷 4：Drawer.CloseTrigger 绑定 styles.closeTrigger 且显式声明 position: static，避免遮挡头部操作按钮", () => {
		const drawerTsx = readFileSync(
			resolve(WEB_SRC_DIR, "components/ai/ai-chat-drawer.tsx"),
			"utf8",
		);
		const drawerCss = readFileSync(
			resolve(WEB_SRC_DIR, "components/ai/ai-chat-drawer.module.css"),
			"utf8",
		);

		const closeTriggers = drawerTsx.match(/<Drawer\.CloseTrigger\b[^>]*>/g);
		expect(closeTriggers).not.toBeNull();
		expect(closeTriggers?.length).toBeGreaterThanOrEqual(1);
		for (const tag of closeTriggers ?? []) {
			expect(tag).toContain("className={styles.closeTrigger}");
		}

		const closeTriggerRule = drawerCss.match(
			/\.closeTrigger\s*\{([^}]*)\}/m,
		)?.[1];
		expect(closeTriggerRule).toBeDefined();
		expect(closeTriggerRule).toMatch(/\bposition\s*:\s*static\s*;/);
		expect(closeTriggerRule).not.toMatch(
			/\bposition\s*:\s*(absolute|fixed)\s*;/,
		);
	});

	it("缺陷 5：任意 AI 配置变更组合保存后，必同时失效 config、index-status 与 availability 三类缓存", async () => {
		const configChangeArb = fc.record({
			enabled: fc.boolean(),
			chatModel: fc.string({ minLength: 1, maxLength: 32 }),
			embeddingModel: fc.string({ minLength: 1, maxLength: 32 }),
			topK: fc.integer({ min: 1, max: 30 }),
			minSimilarity: fc.double({ min: 0, max: 1, noNaN: true }),
			maxFileSizeMb: fc.integer({ min: 1, max: 200 }),
		});

		await fc.assert(
			fc.asyncProperty(configChangeArb, async (_change) => {
				const queryClient = new QueryClient({
					defaultOptions: {
						queries: {
							staleTime: 30_000,
						},
					},
				});

				// 预先填充 30 秒新鲜缓存，模拟用户刚打开过页面与抽屉
				queryClient.setQueryData(["ai", "config"], { enabled: false });
				queryClient.setQueryData(["ai", "index-status"], { total: 0 });
				queryClient.setQueryData(["ai", "availability"], { available: false });

				const invalidatedKeys: string[] = [];
				const origInvalidate = queryClient.invalidateQueries.bind(queryClient);
				queryClient.invalidateQueries = ((filters?: {
					queryKey?: readonly unknown[];
				}) => {
					if (filters?.queryKey) {
						invalidatedKeys.push(filters.queryKey.join(":"));
					}
					return origInvalidate(filters);
				}) as typeof queryClient.invalidateQueries;

				await invalidateAiConfigCaches(queryClient);

				expect(invalidatedKeys).toContain("ai:config");
				expect(invalidatedKeys).toContain("ai:index-status");
				expect(invalidatedKeys).toContain("ai:availability");
				expect(
					queryClient.getQueryState(["ai", "availability"])?.isInvalidated,
				).toBe(true);
				expect(queryClient.getQueryState(["ai", "config"])?.isInvalidated).toBe(
					true,
				);
				expect(
					queryClient.getQueryState(["ai", "index-status"])?.isInvalidated,
				).toBe(true);

				queryClient.clear();
			}),
			{ numRuns: 100 },
		);

		expect(AI_CONFIG_MUTATION_INVALIDATE_KEYS).toContainEqual([
			"ai",
			"availability",
		]);
	});

	it("缺陷 8（前端）：前端初始 stageMessage 及 ai-chat-provider 中的阶段文案非空且绝不以省略号结尾", () => {
		expect(INITIAL_AI_CHAT_STAGE_MESSAGE.trim().length).toBeGreaterThan(0);
		expect(INITIAL_AI_CHAT_STAGE_MESSAGE).not.toMatch(TRAILING_ELLIPSIS_RE);

		const providerTsx = readFileSync(
			resolve(WEB_SRC_DIR, "components/ai/ai-chat-provider.tsx"),
			"utf8",
		);
		const stageMessageLiterals = [
			...providerTsx.matchAll(/stageMessage\s*:\s*["']([^"']+)["']/g),
		].map((match) => match[1] ?? "");

		for (const literal of stageMessageLiterals) {
			expect(literal).not.toMatch(TRAILING_ELLIPSIS_RE);
		}
	});

	it("缺陷 10：AiIndexBadge 在全部索引状态与边界输入下均使用规范档位图标尺寸，绝不出现 size-3", () => {
		const statusArb = fc.oneof(
			fc.constant(undefined),
			fc.constantFrom<AiIndexStatus>(
				"pending",
				"indexing",
				"ready",
				"failed",
				"skipped",
			),
			fc.string({ maxLength: 16 }).map((s) => s as unknown as AiIndexStatus),
		);

		const itemArb = fc.option(
			fc.record({
				nodeId: fc.constant("node_1"),
				status: statusArb.map((s) => (s ?? "pending") as AiIndexStatus),
				chunkCount: fc.nat({ max: 500 }),
				currentModelMatched: fc.boolean(),
				error: fc.option(fc.string({ maxLength: 40 }), { nil: null }),
				updatedAt: fc.constant("2026-12-16T00:00:00.000Z"),
			}),
			{ nil: undefined },
		);

		const allowedSet = new Set<string>(ALLOWED_UI_ICON_SIZE_CLASSES);

		fc.assert(
			fc.property(
				itemArb,
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				(item, aiEnabled, hasTrigger, triggering) => {
					const presentation = resolveAiIndexBadgePresentation({
						item: item as AiNodeIndexStatus | undefined,
						aiEnabled,
						hasTrigger,
						triggering,
					});

					for (const className of [
						presentation.iconClassName,
						presentation.actionIconClassName,
					]) {
						const sizeTokens = className.match(/\bsize-[\d.]+\b/g) ?? [];
						expect(sizeTokens.length).toBeGreaterThanOrEqual(1);
						for (const token of sizeTokens) {
							expect(token).not.toBe("size-3");
							expect(allowedSet.has(token)).toBe(true);
						}
					}
				},
			),
			{ numRuns: 200 },
		);

		// 同时静态检查组件源码，防止有人绕过 presentation helper 写回 size-3
		const badgeTsx = readFileSync(
			resolve(WEB_SRC_DIR, "components/drive/ai-index-badge.tsx"),
			"utf8",
		);
		expect(badgeTsx).not.toMatch(/\bsize-3\b(?!\.)/);
	});
});
