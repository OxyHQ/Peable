-- oxy:deploy-phase=pre
-- ADR 0015 §3: `payment_intent_data.application_fee_amount`, the fee a platform
-- sets on the direct charge its Checkout Session creates for its seller. Hot
-- table, this DDL alone: a nullable column with no default is metadata-only, no
-- rewrite. NULL is Peable's default fee, which is every existing session; the
-- payment's own CHECK (`payment_intents_destination_fields_check`) is the
-- final guard on the amount.
ALTER TABLE "checkout_sessions" ADD COLUMN "payment_intent_application_fee_amount" text;
