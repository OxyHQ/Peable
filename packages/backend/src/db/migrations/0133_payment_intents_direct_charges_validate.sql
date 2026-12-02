-- oxy:deploy-phase=post
-- Validate the direct-charge constraints with ordinary traffic running.
ALTER TABLE "payment_intents" VALIDATE CONSTRAINT "payment_intents_charge_account_merchant_fkey";--> statement-breakpoint
ALTER TABLE "payment_intents" VALIDATE CONSTRAINT "payment_intents_direct_charge_check";--> statement-breakpoint
ALTER TABLE "payment_intents" VALIDATE CONSTRAINT "payment_intents_destination_fields_check";
