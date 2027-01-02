-- oxy:deploy-phase=pre
-- ADR 0027 D2a and D8: `connected_accounts.app` and `webhook_endpoints.app`,
-- the first-party app scope that opened the seller / registered the endpoint;
-- NULL for every existing row and every one the merchant's own credential
-- makes. Nullable columns with no default are metadata-only, no rewrite, on the
-- hot `connected_accounts` too (as 0153), so no backfill and no validation.
ALTER TABLE "connected_accounts" ADD COLUMN "app" text;
--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD COLUMN "app" text;
