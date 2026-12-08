DROP INDEX "email_verification_tokens_hash_idx";--> statement-breakpoint
DROP INDEX "password_reset_tokens_hash_idx";--> statement-breakpoint
DROP INDEX "admin_invites_token_idx";--> statement-breakpoint
ALTER TABLE "admin_invites" ADD COLUMN "failed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_verification_tokens" ADD COLUMN "failed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_verification_tokens" ADD COLUMN "invalidated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD COLUMN "email" text;--> statement-breakpoint
UPDATE "password_reset_tokens" p SET "email" = lower(u."email") FROM "user" u WHERE p."user_id" = u."id";--> statement-breakpoint
DELETE FROM "password_reset_tokens" WHERE "email" IS NULL;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ALTER COLUMN "email" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD COLUMN "failed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD COLUMN "invalidated_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "email_verification_tokens_email_purpose_idx" ON "email_verification_tokens" ("email","purpose");--> statement-breakpoint
CREATE INDEX "password_reset_tokens_email_idx" ON "password_reset_tokens" ("email");