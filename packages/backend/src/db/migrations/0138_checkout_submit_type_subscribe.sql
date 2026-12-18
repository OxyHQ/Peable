-- oxy:deploy-phase=pre
-- Stripe's `submit_type: subscribe` (ADR 0027 D7). Hot table, so this file
-- holds only its own DDL. HAND EDIT: the widened CHECK is added NOT VALID and
-- 0139 (post) validates it; every existing row is in the narrower set, so
-- validation cannot fail.
ALTER TABLE "checkout_sessions" DROP CONSTRAINT "checkout_sessions_submit_type_check";--> statement-breakpoint
ALTER TABLE "checkout_sessions" ADD CONSTRAINT "checkout_sessions_submit_type_check" CHECK (submit_type in ('auto', 'pay', 'book', 'donate', 'subscribe')) NOT VALID;
