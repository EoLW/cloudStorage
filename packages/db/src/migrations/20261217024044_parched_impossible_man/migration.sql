DELETE FROM "ai_document_chunks";--> statement-breakpoint
DELETE FROM "ai_document_indexes";--> statement-breakpoint
ALTER TABLE "ai_document_chunks" ALTER COLUMN "embedding" SET DATA TYPE halfvec(1024) USING "embedding"::halfvec(1024);
