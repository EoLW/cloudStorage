import {
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	appSettings,
	type Database,
	eq,
} from "@cloudstorage/db";
import { decryptSecret, encryptSecret } from "@cloudstorage/storage";

import { normalizeBaseUrl } from "./client";
import { AI_ERROR_CODES, AiError } from "./errors";
import type {
	AiConfigPublic,
	AiConfigResolved,
	AiConfigStored,
	AiConfigUpdateInput,
	AiConfigUpdateResult,
	AiModuleDeps,
} from "./types";

export const AI_CONFIG_SETTING_KEY = "ai.config";
export const MASKED_API_KEY = "••••••••";

export const DEFAULT_AI_CONFIG_STORED: AiConfigStored = {
	enabled: false,
	chat: {
		baseUrl: "",
		apiKeyEncrypted: null,
		model: "",
		timeoutMs: 30_000,
	},
	embedding: {
		baseUrl: "",
		apiKeyEncrypted: null,
		model: "",
		dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
		sendDimensions: true,
		timeoutMs: 30_000,
	},
	retrieval: {
		topK: 8,
		minSimilarity: 0.25,
		maxFileSizeMb: 20,
	},
};

function mergeStoredConfig(
	raw: Partial<AiConfigStored> | null,
): AiConfigStored {
	return {
		enabled: Boolean(raw?.enabled ?? DEFAULT_AI_CONFIG_STORED.enabled),
		chat: {
			baseUrl: raw?.chat?.baseUrl ?? DEFAULT_AI_CONFIG_STORED.chat.baseUrl,
			apiKeyEncrypted: raw?.chat?.apiKeyEncrypted ?? null,
			model: raw?.chat?.model ?? DEFAULT_AI_CONFIG_STORED.chat.model,
			timeoutMs:
				typeof raw?.chat?.timeoutMs === "number" && raw.chat.timeoutMs > 0
					? raw.chat.timeoutMs
					: DEFAULT_AI_CONFIG_STORED.chat.timeoutMs,
		},
		embedding: {
			baseUrl:
				raw?.embedding?.baseUrl ?? DEFAULT_AI_CONFIG_STORED.embedding.baseUrl,
			apiKeyEncrypted: raw?.embedding?.apiKeyEncrypted ?? null,
			model: raw?.embedding?.model ?? DEFAULT_AI_CONFIG_STORED.embedding.model,
			dimensions:
				typeof raw?.embedding?.dimensions === "number" &&
				raw.embedding.dimensions > 0
					? raw.embedding.dimensions
					: DEFAULT_AI_CONFIG_STORED.embedding.dimensions,
			sendDimensions:
				typeof raw?.embedding?.sendDimensions === "boolean"
					? raw.embedding.sendDimensions
					: DEFAULT_AI_CONFIG_STORED.embedding.sendDimensions,
			timeoutMs:
				typeof raw?.embedding?.timeoutMs === "number" &&
				raw.embedding.timeoutMs > 0
					? raw.embedding.timeoutMs
					: DEFAULT_AI_CONFIG_STORED.embedding.timeoutMs,
		},
		retrieval: {
			topK:
				typeof raw?.retrieval?.topK === "number" && raw.retrieval.topK > 0
					? raw.retrieval.topK
					: DEFAULT_AI_CONFIG_STORED.retrieval.topK,
			minSimilarity:
				typeof raw?.retrieval?.minSimilarity === "number"
					? raw.retrieval.minSimilarity
					: DEFAULT_AI_CONFIG_STORED.retrieval.minSimilarity,
			maxFileSizeMb:
				typeof raw?.retrieval?.maxFileSizeMb === "number" &&
				raw.retrieval.maxFileSizeMb > 0
					? raw.retrieval.maxFileSizeMb
					: DEFAULT_AI_CONFIG_STORED.retrieval.maxFileSizeMb,
		},
		updatedAt: raw?.updatedAt,
	};
}

export async function readAiConfigStored(
	db: Database,
): Promise<AiConfigStored | null> {
	const rows = await db
		.select()
		.from(appSettings)
		.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY))
		.limit(1);
	const row = rows[0];
	if (!row?.value || typeof row.value !== "object") {
		return null;
	}
	return mergeStoredConfig(row.value as Partial<AiConfigStored>);
}

export function toPublicAiConfig(
	stored: AiConfigStored | null,
): AiConfigPublic {
	const merged = mergeStoredConfig(stored);
	const chatKeyConfigured = Boolean(merged.chat.apiKeyEncrypted);
	const embeddingKeyConfigured = Boolean(merged.embedding.apiKeyEncrypted);
	const configured = Boolean(
		merged.chat.baseUrl.trim() &&
			merged.chat.model.trim() &&
			merged.embedding.baseUrl.trim() &&
			merged.embedding.model.trim() &&
			merged.embedding.dimensions === AI_EMBEDDING_COLUMN_DIMENSIONS,
	);

	return {
		enabled: merged.enabled,
		chat: {
			baseUrl: merged.chat.baseUrl,
			apiKeyConfigured: chatKeyConfigured,
			apiKeyMasked: chatKeyConfigured ? MASKED_API_KEY : null,
			model: merged.chat.model,
			timeoutMs: merged.chat.timeoutMs,
		},
		embedding: {
			baseUrl: merged.embedding.baseUrl,
			apiKeyConfigured: embeddingKeyConfigured,
			apiKeyMasked: embeddingKeyConfigured ? MASKED_API_KEY : null,
			model: merged.embedding.model,
			dimensions: merged.embedding.dimensions,
			sendDimensions:
				merged.embedding.sendDimensions ??
				DEFAULT_AI_CONFIG_STORED.embedding.sendDimensions ??
				true,
			timeoutMs: merged.embedding.timeoutMs,
		},
		retrieval: {
			topK: merged.retrieval.topK,
			minSimilarity: merged.retrieval.minSimilarity,
			maxFileSizeMb: merged.retrieval.maxFileSizeMb,
		},
		configured,
		updatedAt: merged.updatedAt ?? null,
	};
}

export function resolveAiConfig(
	stored: AiConfigStored | null,
	encryptionKey: string,
): AiConfigResolved {
	const merged = mergeStoredConfig(stored);
	return {
		...resolveRetrievalConfig(merged, encryptionKey),
		chat: {
			baseUrl: merged.chat.baseUrl,
			apiKey: merged.chat.apiKeyEncrypted
				? decryptSecret(merged.chat.apiKeyEncrypted, encryptionKey)
				: "",
			model: merged.chat.model,
			timeoutMs: merged.chat.timeoutMs,
		},
	};
}

export function assertEmbeddingReady(
	config: Pick<AiConfigStored | AiConfigResolved, "enabled" | "embedding">,
): void {
	if (!config.enabled) {
		throw new AiError(AI_ERROR_CODES.AI_DISABLED, "AI 功能尚未启用");
	}
	if (!config.embedding.baseUrl.trim() || !config.embedding.model.trim()) {
		throw new AiError(
			AI_ERROR_CODES.AI_NOT_CONFIGURED,
			"请先配置向量化模型的接口地址与模型标识",
		);
	}
	if (config.embedding.dimensions !== AI_EMBEDDING_COLUMN_DIMENSIONS) {
		throw new AiError(
			AI_ERROR_CODES.AI_DIMENSION_MISMATCH,
			`向量维度配置（${config.embedding.dimensions}）与数据库向量列（${AI_EMBEDDING_COLUMN_DIMENSIONS}）不一致`,
		);
	}
}

// 检索和索引共用同一份就绪校验，只解密向量化模型的密钥。
export async function readReadyRetrievalConfig({
	db,
	encryptionKey,
}: Pick<AiModuleDeps, "db" | "encryptionKey">) {
	const stored = (await readAiConfigStored(db)) ?? DEFAULT_AI_CONFIG_STORED;
	assertEmbeddingReady(stored);
	return resolveRetrievalConfig(stored, encryptionKey);
}

export function resolveRetrievalConfig(
	stored: AiConfigStored | null,
	encryptionKey: string,
): Omit<AiConfigResolved, "chat"> {
	const merged = stored ?? DEFAULT_AI_CONFIG_STORED;
	let apiKey = "";
	if (merged.embedding.apiKeyEncrypted) {
		try {
			apiKey = decryptSecret(merged.embedding.apiKeyEncrypted, encryptionKey);
		} catch {
			throw new AiError(
				AI_ERROR_CODES.AI_NOT_CONFIGURED,
				"向量化模型密钥失效，请重新配置",
			);
		}
	}
	return {
		enabled: merged.enabled,
		embedding: {
			baseUrl: merged.embedding.baseUrl,
			apiKey,
			model: merged.embedding.model,
			dimensions: merged.embedding.dimensions,
			sendDimensions:
				merged.embedding.sendDimensions ??
				DEFAULT_AI_CONFIG_STORED.embedding.sendDimensions ??
				true,
			timeoutMs: merged.embedding.timeoutMs,
		},
		retrieval: {
			topK: merged.retrieval.topK,
			minSimilarity: merged.retrieval.minSimilarity,
			maxFileSizeMb: merged.retrieval.maxFileSizeMb,
		},
		updatedAt: merged.updatedAt ?? null,
	};
}

function validatePositiveInt(
	value: number,
	min: number,
	max: number,
	label: string,
) {
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			`${label}必须在 ${min} 到 ${max} 之间`,
		);
	}
}

export async function saveAiConfig(
	db: Database,
	input: AiConfigUpdateInput,
	options: {
		encryptionKey: string;
		now: Date;
	},
): Promise<AiConfigUpdateResult> {
	const chatBaseUrl = input.chat.baseUrl.trim()
		? normalizeBaseUrl(input.chat.baseUrl)
		: "";
	const embeddingBaseUrl = input.embedding.baseUrl.trim()
		? normalizeBaseUrl(input.embedding.baseUrl)
		: "";
	const chatModel = input.chat.model.trim();
	const embeddingModel = input.embedding.model.trim();

	validatePositiveInt(input.chat.timeoutMs, 1_000, 300_000, "对话模型超时时间");
	validatePositiveInt(
		input.embedding.timeoutMs,
		1_000,
		300_000,
		"向量化模型超时时间",
	);
	validatePositiveInt(input.embedding.dimensions, 64, 4096, "向量维度");
	if (input.embedding.dimensions !== AI_EMBEDDING_COLUMN_DIMENSIONS) {
		throw new AiError(
			AI_ERROR_CODES.AI_DIMENSION_MISMATCH,
			`向量维度已锁定为 ${AI_EMBEDDING_COLUMN_DIMENSIONS}（与数据库 halfvec(${AI_EMBEDDING_COLUMN_DIMENSIONS}) 列一致），不支持保存 ${input.embedding.dimensions} 维`,
			{
				details: {
					expected: AI_EMBEDDING_COLUMN_DIMENSIONS,
					actual: input.embedding.dimensions,
				},
			},
		);
	}
	validatePositiveInt(input.retrieval.topK, 1, 30, "检索召回数量");
	validatePositiveInt(input.retrieval.maxFileSizeMb, 1, 100, "单文件大小上限");

	if (
		!Number.isFinite(input.retrieval.minSimilarity) ||
		input.retrieval.minSimilarity < 0 ||
		input.retrieval.minSimilarity > 1
	) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"最低相似度阈值必须在 0 到 1 之间",
		);
	}

	if (input.enabled && (!embeddingBaseUrl || !embeddingModel)) {
		throw new AiError(
			AI_ERROR_CODES.BAD_REQUEST,
			"启用 AI 前请先填写完整的向量化模型接口地址与模型标识",
		);
	}

	const existing = await readAiConfigStored(db);
	const chatKeyInput = input.chat.apiKey?.trim();
	const embeddingKeyInput = input.embedding.apiKey?.trim();

	const next: AiConfigStored = {
		enabled: input.enabled,
		chat: {
			baseUrl: chatBaseUrl,
			apiKeyEncrypted: chatKeyInput
				? encryptSecret(chatKeyInput, options.encryptionKey)
				: (existing?.chat.apiKeyEncrypted ?? null),
			model: chatModel,
			timeoutMs: input.chat.timeoutMs,
		},
		embedding: {
			baseUrl: embeddingBaseUrl,
			apiKeyEncrypted: embeddingKeyInput
				? encryptSecret(embeddingKeyInput, options.encryptionKey)
				: (existing?.embedding.apiKeyEncrypted ?? null),
			model: embeddingModel,
			dimensions: input.embedding.dimensions,
			sendDimensions:
				input.embedding.sendDimensions ??
				existing?.embedding.sendDimensions ??
				DEFAULT_AI_CONFIG_STORED.embedding.sendDimensions,
			timeoutMs: input.embedding.timeoutMs,
		},
		retrieval: {
			topK: input.retrieval.topK,
			minSimilarity: input.retrieval.minSimilarity,
			maxFileSizeMb: input.retrieval.maxFileSizeMb,
		},
		updatedAt: options.now.toISOString(),
	};

	await db
		.insert(appSettings)
		.values({
			key: AI_CONFIG_SETTING_KEY,
			value: next,
			updatedAt: options.now,
		})
		.onConflictDoUpdate({
			target: appSettings.key,
			set: {
				value: next,
				updatedAt: options.now,
			},
		});

	const previousEmbeddingModel = existing?.embedding.model.trim() ?? "";
	const previousEmbeddingDimensions = existing?.embedding.dimensions;
	const embeddingModelChanged = Boolean(
		previousEmbeddingModel &&
			embeddingModel &&
			previousEmbeddingModel !== embeddingModel,
	);
	const embeddingDimensionsChanged = Boolean(
		previousEmbeddingDimensions &&
			previousEmbeddingDimensions !== input.embedding.dimensions,
	);

	return {
		config: toPublicAiConfig(next),
		embeddingModelChanged,
		embeddingDimensionsChanged,
		needsRebuild: embeddingModelChanged,
	};
}
