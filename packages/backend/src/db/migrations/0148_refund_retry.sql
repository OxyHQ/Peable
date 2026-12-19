-- oxy:deploy-phase=pre
-- Refunds retry by themselves: a refund whose provider call failed TRANSIENTLY
-- is sent again by the refund retrier on a backoff, under the same provider
-- idempotency key. Three columns on refunds (the due instant, the sender's
-- lease, the count of transient failures; the count's constant default is a
-- catalog-only change) and the retrier's partial index. Nothing existing is
-- backfilled: a refund left pending before this release is resumed as before,
-- by the merchant repeating its external_ref.
ALTER TABLE "refunds" ADD COLUMN "next_action_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "failed_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "refunds_next_action_at_idx" ON "refunds" USING btree ("next_action_at") WHERE "refunds"."next_action_at" is not null;
