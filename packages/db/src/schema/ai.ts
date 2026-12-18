import {
	halfvec,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth";
import { driveNodes } from "./drive";

export const AI_EMBEDDING_COLUMN_DIMENSIONS = 1024;

export const AI_DOCUMENT_INDEX_STATUSES = [
	"pending",
	"indexing",
	"ready",
	"failed",
	"skipped",
] as const;

export type AiDocumentIndexStatus = (typeof AI_DOCUMENT_INDEX_STATUSES)[number];

export const AI_DOCUMENT_SKIP_REASONS = [
	"size_exceeded",
	"no_text_layer",
	"empty_content",
	"unsupported_format",
] as const;
export type AiDocumentSkipReason = (typeof AI_DOCUMENT_SKIP_REASONS)[number];

export const AI_CHAT_SCOPE_TYPES = ["workspace", "folder", "file"] as const;
export type AiChatScopeType = (typeof AI_CHAT_SCOPE_TYPES)[number];

export const AI_CHAT_MESSAGE_ROLES = ["user", "assistant"] as const;
export type AiChatMessageRole = (typeof AI_CHAT_MESSAGE_ROLES)[number];

export const AI_CHAT_MESSAGE_STATUSES = [
	"completed",
	"aborted",
	"refused",
	"error",
] as const;
export type AiChatMessageStatus = (typeof AI_CHAT_MESSAGE_STATUSES)[number];

export type AiChatTokenUsage = {
	promptTokens: number;
	completionTokens: number;
	totalTokens: number;
};

export type AiChunkLocator =
	| {
			kind: "markdown";
			headingPath: string[];
			lineStart: number;
			lineEnd: number;
			excerpt: string;
	  }
	| {
			kind: "text";
			lineStart: number;
			lineEnd: number;
			excerpt: string;
	  }
	| {
			kind: "pdf";
			pageStart: number;
			pageEnd: number;
			excerpt: string;
	  }
	| {
			kind: "docx";
			paragraphStart: number;
			paragraphEnd: number;
			excerpt: string;
	  };

export const aiDocumentIndexes = pgTable(
	"ai_document_indexes",
	{
		nodeId: text("node_id")
			.primaryKey()
			.references(() => driveNodes.id, { onDelete: "cascade" }),
		status: text("status")
			.$type<AiDocumentIndexStatus>()
			.default("pending")
			.notNull(),
		contentSha256: text("content_sha256"),
		embeddingModel: text("embedding_model"),
		embeddingDimensions: integer("embedding_dimensions"),
		chunkCount: integer("chunk_count").default(0).notNull(),
		error: text("error"),
		// 历史跳过记录没有可靠的结构化原因，保留空值。
		skipReason: text("skip_reason").$type<AiDocumentSkipReason>(),
		indexedAt: timestamp("indexed_at", { withTimezone: true }),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("ai_document_indexes_reuse_idx").on(
			table.status,
			table.contentSha256,
			table.embeddingModel,
			table.embeddingDimensions,
		),
		index("ai_document_indexes_status_updated_idx").on(
			table.status,
			table.updatedAt,
		),
	],
);

export const aiDocumentChunks = pgTable(
	"ai_document_chunks",
	{
		id: text("id").primaryKey(),
		nodeId: text("node_id")
			.notNull()
			.references(() => driveNodes.id, { onDelete: "cascade" }),
		chunkIndex: integer("chunk_index").notNull(),
		content: text("content").notNull(),
		tokenCount: integer("token_count").notNull(),
		locator: jsonb("locator").$type<AiChunkLocator>().notNull(),
		embedding: halfvec("embedding", {
			dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
		}).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		uniqueIndex("ai_document_chunks_node_chunk_idx").on(
			table.nodeId,
			table.chunkIndex,
		),
	],
);

export type AiChatCitation = {
	index: number;
	chunkId: string;
	nodeId: string;
	nodeName: string;
	mimeType?: string | null;
	extension?: string | null;
	size?: number | null;
	score: number;
	vectorScore?: number | null;
	keywordScore?: number | null;
	locator: AiChunkLocator;
	used: boolean;
};

export const aiChatSessions = pgTable(
	"ai_chat_sessions",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		title: text("title").notNull(),
		scopeType: text("scope_type").$type<AiChatScopeType>().notNull(),
		scopeNodeId: text("scope_node_id").references(() => driveNodes.id, {
			onDelete: "set null",
		}),
		scopeNodeName: text("scope_node_name"),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("ai_chat_sessions_user_updated_idx").on(
			table.userId,
			table.updatedAt,
		),
		index("ai_chat_sessions_scope_node_idx").on(table.scopeNodeId),
	],
);

export const aiChatMessages = pgTable(
	"ai_chat_messages",
	{
		id: text("id").primaryKey(),
		sessionId: text("session_id")
			.notNull()
			.references(() => aiChatSessions.id, { onDelete: "cascade" }),
		role: text("role").$type<AiChatMessageRole>().notNull(),
		status: text("status")
			.$type<AiChatMessageStatus>()
			.default("completed")
			.notNull(),
		content: text("content").notNull(),
		citations: jsonb("citations")
			.$type<AiChatCitation[]>()
			.default([])
			.notNull(),
		model: text("model"),
		usage: jsonb("usage").$type<AiChatTokenUsage>(),
		createdAt: timestamp("created_at", { withTimezone: true })
			.defaultNow()
			.notNull(),
	},
	(table) => [
		index("ai_chat_messages_session_created_idx").on(
			table.sessionId,
			table.createdAt,
		),
	],
);

export type AiDocumentIndexRow = typeof aiDocumentIndexes.$inferSelect;
export type AiDocumentChunkRow = typeof aiDocumentChunks.$inferSelect;
export type AiChatSessionRow = typeof aiChatSessions.$inferSelect;
export type AiChatMessageRow = typeof aiChatMessages.$inferSelect;
