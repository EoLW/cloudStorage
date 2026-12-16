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

import { driveNodes } from "./drive";

export const AI_EMBEDDING_COLUMN_DIMENSIONS = 1536;

export const AI_DOCUMENT_INDEX_STATUSES = [
	"pending",
	"indexing",
	"ready",
	"failed",
	"skipped",
] as const;

export type AiDocumentIndexStatus = (typeof AI_DOCUMENT_INDEX_STATUSES)[number];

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

export type AiDocumentIndexRow = typeof aiDocumentIndexes.$inferSelect;
export type AiDocumentChunkRow = typeof aiDocumentChunks.$inferSelect;
