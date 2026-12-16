CREATE EXTENSION IF NOT EXISTS vector;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE TABLE "ai_document_chunks" (
	"id" text PRIMARY KEY,
	"node_id" text NOT NULL,
	"chunk_index" integer NOT NULL,
	"content" text NOT NULL,
	"token_count" integer NOT NULL,
	"locator" jsonb NOT NULL,
	"embedding" halfvec(1536) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_document_indexes" (
	"node_id" text PRIMARY KEY,
	"status" text DEFAULT 'pending' NOT NULL,
	"content_sha256" text,
	"embedding_model" text,
	"embedding_dimensions" integer,
	"chunk_count" integer DEFAULT 0 NOT NULL,
	"error" text,
	"indexed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "ai_document_chunks_node_chunk_idx" ON "ai_document_chunks" ("node_id","chunk_index");--> statement-breakpoint
CREATE INDEX "ai_document_indexes_reuse_idx" ON "ai_document_indexes" ("status","content_sha256","embedding_model","embedding_dimensions");--> statement-breakpoint
CREATE INDEX "ai_document_indexes_status_updated_idx" ON "ai_document_indexes" ("status","updated_at");--> statement-breakpoint
ALTER TABLE "ai_document_chunks" ADD CONSTRAINT "ai_document_chunks_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_document_indexes" ADD CONSTRAINT "ai_document_indexes_node_id_drive_nodes_id_fkey" FOREIGN KEY ("node_id") REFERENCES "drive_nodes"("id") ON DELETE CASCADE;