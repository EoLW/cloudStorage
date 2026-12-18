CREATE TABLE "mcp_credentials" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"token_prefix" text NOT NULL,
	"token_hash" text NOT NULL,
	"permission" text NOT NULL,
	"scoped_to_root" boolean NOT NULL,
	"root_node_id" text,
	"root_node_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_credentials_token_hash_idx" ON "mcp_credentials" ("token_hash");--> statement-breakpoint
CREATE INDEX "mcp_credentials_user_idx" ON "mcp_credentials" ("user_id");--> statement-breakpoint
CREATE INDEX "mcp_credentials_root_node_idx" ON "mcp_credentials" ("root_node_id");--> statement-breakpoint
ALTER TABLE "mcp_credentials" ADD CONSTRAINT "mcp_credentials_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "mcp_credentials" ADD CONSTRAINT "mcp_credentials_root_node_id_drive_nodes_id_fkey" FOREIGN KEY ("root_node_id") REFERENCES "drive_nodes"("id") ON DELETE SET NULL;