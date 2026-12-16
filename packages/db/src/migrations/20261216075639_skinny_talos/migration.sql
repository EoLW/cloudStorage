CREATE TABLE "ai_chat_messages" (
	"id" text PRIMARY KEY,
	"session_id" text NOT NULL,
	"role" text NOT NULL,
	"status" text DEFAULT 'completed' NOT NULL,
	"content" text NOT NULL,
	"citations" jsonb DEFAULT '[]' NOT NULL,
	"model" text,
	"usage" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ai_chat_sessions" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"title" text NOT NULL,
	"scope_type" text NOT NULL,
	"scope_node_id" text,
	"scope_node_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "ai_chat_messages_session_created_idx" ON "ai_chat_messages" ("session_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_chat_sessions_user_updated_idx" ON "ai_chat_sessions" ("user_id","updated_at");--> statement-breakpoint
CREATE INDEX "ai_chat_sessions_scope_node_idx" ON "ai_chat_sessions" ("scope_node_id");--> statement-breakpoint
ALTER TABLE "ai_chat_messages" ADD CONSTRAINT "ai_chat_messages_session_id_ai_chat_sessions_id_fkey" FOREIGN KEY ("session_id") REFERENCES "ai_chat_sessions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_chat_sessions" ADD CONSTRAINT "ai_chat_sessions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "ai_chat_sessions" ADD CONSTRAINT "ai_chat_sessions_scope_node_id_drive_nodes_id_fkey" FOREIGN KEY ("scope_node_id") REFERENCES "drive_nodes"("id") ON DELETE SET NULL;