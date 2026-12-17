import { z } from "zod";

import { AI_ERROR_CODES, createAiModule, isAiError } from "../ai";
import type { Context } from "../context";
import { founderProcedure, protectedProcedure } from "../index";
import { writeAudit } from "../lib/audit";
import { badRequest, conflict, forbidden, gone, notFound } from "../lib/errors";

function aiFromContext(context: Context) {
	return createAiModule({
		db: context.db,
		encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
		storage: context.storage,
		queue: context.queue,
		fetch: context.aiFetch,
		now: context.now,
	});
}

function rethrowOrpcAiError(error: unknown): never {
	if (isAiError(error)) {
		if (error.code === AI_ERROR_CODES.NOT_FOUND) {
			throw notFound(error.message);
		}
		if (error.code === AI_ERROR_CODES.AI_SCOPE_GONE) {
			throw gone(error.message);
		}
		if (error.code === AI_ERROR_CODES.AI_SESSION_READ_ONLY) {
			throw conflict(error.message, error.details);
		}
		if (
			error.code === AI_ERROR_CODES.BAD_REQUEST ||
			error.code === AI_ERROR_CODES.AI_DIMENSION_MISMATCH ||
			error.code === AI_ERROR_CODES.AI_DISABLED ||
			error.code === AI_ERROR_CODES.AI_NOT_CONFIGURED
		) {
			throw badRequest(error.message);
		}
	}
	throw error;
}

const modelBaseUrlSchema = z.string().trim().max(500);
const modelNameSchema = z.string().trim().max(200);
const apiKeySchema = z.string().max(1000).optional();
const timeoutMsSchema = z.number().int().min(1_000).max(300_000);

const updateConfigInputSchema = z.object({
	enabled: z.boolean(),
	chat: z.object({
		baseUrl: modelBaseUrlSchema,
		apiKey: apiKeySchema,
		model: modelNameSchema,
		timeoutMs: timeoutMsSchema,
	}),
	embedding: z.object({
		baseUrl: modelBaseUrlSchema,
		apiKey: apiKeySchema,
		model: modelNameSchema,
		dimensions: z.number().int().min(64).max(4096),
		sendDimensions: z.boolean().optional(),
		timeoutMs: timeoutMsSchema,
	}),
	retrieval: z.object({
		topK: z.number().int().min(1).max(30),
		minSimilarity: z.number().min(0).max(1),
		maxFileSizeMb: z.number().int().min(1).max(100),
	}),
});

const probeInputSchema = z.object({
	target: z.enum(["chat", "embedding"]),
	override: z
		.object({
			baseUrl: modelBaseUrlSchema.optional(),
			apiKey: apiKeySchema,
			model: modelNameSchema.optional(),
			dimensions: z.number().int().min(64).max(4096).optional(),
			sendDimensions: z.boolean().optional(),
			timeoutMs: timeoutMsSchema.optional(),
		})
		.optional(),
});

export const aiRouter = {
	getConfig: founderProcedure.handler(async ({ context }) => {
		return aiFromContext(context).getConfig();
	}),

	updateConfig: founderProcedure
		.input(updateConfigInputSchema)
		.handler(async ({ input, context }) => {
			try {
				const result = await aiFromContext(context).updateConfig(input);
				await writeAudit(context, {
					action: "ai.config.update",
					resourceType: "settings",
					resourceId: "ai.config",
					metadata: {
						enabled: result.config.enabled,
						chat: {
							baseUrl: result.config.chat.baseUrl,
							model: result.config.chat.model,
							timeoutMs: result.config.chat.timeoutMs,
							apiKey: input.chat.apiKey ? "[已更新]" : undefined,
							apiKeyConfigured: result.config.chat.apiKeyConfigured,
						},
						embedding: {
							baseUrl: result.config.embedding.baseUrl,
							model: result.config.embedding.model,
							dimensions: result.config.embedding.dimensions,
							sendDimensions: result.config.embedding.sendDimensions,
							timeoutMs: result.config.embedding.timeoutMs,
							apiKey: input.embedding.apiKey ? "[已更新]" : undefined,
							apiKeyConfigured: result.config.embedding.apiKeyConfigured,
						},
						retrieval: result.config.retrieval,
						embeddingModelChanged: result.embeddingModelChanged,
						embeddingDimensionsChanged: result.embeddingDimensionsChanged,
						needsRebuild: result.needsRebuild,
					},
				});
				return result;
			} catch (error) {
				rethrowOrpcAiError(error);
			}
		}),

	probeConnection: founderProcedure
		.input(probeInputSchema)
		.handler(async ({ input, context }) => {
			return aiFromContext(context).probeConnection(input);
		}),

	getIndexStatus: protectedProcedure
		.input(
			z
				.object({
					nodeIds: z.array(z.string().min(1)).max(500).optional(),
				})
				.optional(),
		)
		.handler(async ({ input, context }) => {
			return aiFromContext(context).getIndexStatus(input);
		}),

	indexNode: protectedProcedure
		.input(
			z.object({
				nodeId: z.string().min(1),
				force: z.boolean().optional(),
			}),
		)
		.handler(async ({ input, context }) => {
			if (input.force && context.user.role !== "founder") {
				throw forbidden("只有创始人管理员可以强制重建文档索引");
			}
			try {
				const result = await aiFromContext(context).triggerNodeIndex(input);
				await writeAudit(context, {
					action: "ai.index.trigger",
					resourceType: "node",
					resourceId: input.nodeId,
					metadata: {
						force: Boolean(input.force),
						status: result.status,
						enqueued: result.enqueued,
					},
				});
				return result;
			} catch (error) {
				rethrowOrpcAiError(error);
			}
		}),

	rebuildWorkspace: founderProcedure
		.input(
			z
				.object({
					force: z.boolean().optional(),
				})
				.optional(),
		)
		.handler(async ({ input, context }) => {
			const force = Boolean(input?.force);
			try {
				const result = await aiFromContext(context).rebuildWorkspace({
					force,
				});
				await writeAudit(context, {
					action: force ? "ai.index.rebuild_force" : "ai.index.rebuild",
					resourceType: "ai_index",
					resourceId: "workspace",
					metadata: { force, ...result },
				});
				return result;
			} catch (error) {
				rethrowOrpcAiError(error);
			}
		}),

	getChatAvailability: protectedProcedure.handler(async ({ context }) => {
		return aiFromContext(context).getChatAvailability();
	}),

	listSessions: protectedProcedure
		.input(
			z
				.object({
					limit: z.number().int().min(1).max(100).optional(),
					offset: z.number().int().nonnegative().optional(),
				})
				.optional(),
		)
		.handler(async ({ input, context }) => {
			const items = await aiFromContext(context).listChatSessions({
				userId: context.user.id,
				limit: input?.limit,
				offset: input?.offset,
			});
			return {
				items,
				nextOffset:
					items.length === (input?.limit ?? 50)
						? (input?.offset ?? 0) + items.length
						: null,
			};
		}),

	getSession: protectedProcedure
		.input(
			z.object({
				sessionId: z.string().trim().min(1),
			}),
		)
		.handler(async ({ input, context }) => {
			try {
				return await aiFromContext(context).getChatSession({
					userId: context.user.id,
					sessionId: input.sessionId,
				});
			} catch (error) {
				rethrowOrpcAiError(error);
			}
		}),

	deleteSession: protectedProcedure
		.input(
			z.object({
				sessionId: z.string().trim().min(1),
			}),
		)
		.handler(async ({ input, context }) => {
			try {
				return await aiFromContext(context).deleteChatSession({
					userId: context.user.id,
					sessionId: input.sessionId,
				});
			} catch (error) {
				rethrowOrpcAiError(error);
			}
		}),
};
