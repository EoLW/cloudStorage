import { z } from "zod";

import { createAiModule, isAiError } from "../ai";
import { founderProcedure } from "../index";
import { writeAudit } from "../lib/audit";
import { badRequest } from "../lib/errors";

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
			timeoutMs: timeoutMsSchema.optional(),
		})
		.optional(),
});

export const aiRouter = {
	getConfig: founderProcedure.handler(async ({ context }) => {
		const ai = createAiModule({
			db: context.db,
			encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
			fetch: context.aiFetch,
			now: context.now,
		});
		return ai.getConfig();
	}),

	updateConfig: founderProcedure
		.input(updateConfigInputSchema)
		.handler(async ({ input, context }) => {
			const ai = createAiModule({
				db: context.db,
				encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
				fetch: context.aiFetch,
				now: context.now,
			});
			try {
				const result = await ai.updateConfig(input);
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
							timeoutMs: result.config.embedding.timeoutMs,
							apiKey: input.embedding.apiKey ? "[已更新]" : undefined,
							apiKeyConfigured: result.config.embedding.apiKeyConfigured,
						},
						retrieval: result.config.retrieval,
						embeddingModelChanged: result.embeddingModelChanged,
						embeddingDimensionsChanged: result.embeddingDimensionsChanged,
					},
				});
				return result;
			} catch (error) {
				if (isAiError(error) && error.code === "BAD_REQUEST") {
					throw badRequest(error.message);
				}
				throw error;
			}
		}),

	probeConnection: founderProcedure
		.input(probeInputSchema)
		.handler(async ({ input, context }) => {
			const ai = createAiModule({
				db: context.db,
				encryptionKey: context.env.STORAGE_ENCRYPTION_KEY,
				fetch: context.aiFetch,
				now: context.now,
			});
			return ai.probeConnection(input);
		}),
};
