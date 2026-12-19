-- oxy:deploy-phase=pre
-- Paid credit grants (ADR 0027 D6, slice 3), part 2 of 2: validates what 0145
-- added NOT VALID on credit_grants. VALIDATE takes SHARE UPDATE EXCLUSIVE, so
-- reads and writes continue while it scans; `pre` because no row the running
-- image writes can break these (its grants are all `api`, nothing voided), so
-- nothing queued behind it waits for a post phase.
ALTER TABLE "credit_grants" VALIDATE CONSTRAINT "credit_grants_source_invoice_line_item_fkey";--> statement-breakpoint
ALTER TABLE "credit_grants" VALIDATE CONSTRAINT "credit_grants_source_checkout_session_line_item_fkey";--> statement-breakpoint
ALTER TABLE "credit_grants" VALIDATE CONSTRAINT "credit_grants_source_check";--> statement-breakpoint
ALTER TABLE "credit_grants" VALIDATE CONSTRAINT "credit_grants_amount_voided_check";--> statement-breakpoint
ALTER TABLE "credit_grants" VALIDATE CONSTRAINT "credit_grants_source_type_check";
