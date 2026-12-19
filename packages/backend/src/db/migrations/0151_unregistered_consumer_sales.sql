-- oxy:deploy-phase=pre
-- ADR 0027 D9: where a merchant refuses consumer sales it is not registered for
-- (`unregistered_consumer_sales.refuse_in`). One text[] column with a constant
-- default (catalog-only: every existing merchant refuses nowhere, today's
-- behaviour) and its CHECK. tax_settings is small and not hot, so the CHECK is
-- validated in place.
ALTER TABLE "tax_settings" ADD COLUMN "unregistered_consumer_sales_refuse_in" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "tax_settings" ADD CONSTRAINT "tax_settings_refuse_in_check" CHECK (cardinality(unregistered_consumer_sales_refuse_in) <= 300 and array_position(unregistered_consumer_sales_refuse_in, null) is null and array_to_string(unregistered_consumer_sales_refuse_in, ',') ~ '^([A-Z]{2}(,[A-Z]{2})*)?$');
