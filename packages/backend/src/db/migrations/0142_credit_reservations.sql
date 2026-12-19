-- oxy:deploy-phase=pre
-- Credit reservations and the credit ledger (ADR 0027 D6, slice 2), part 1 of
-- 2: credit_reservations and credit_balance_transactions (new tables), and the
-- billing.credit_reservation.created|updated|settled|released|expired event
-- types. The widened events and webhook_endpoints CHECKs are added NOT VALID by
-- hand; 0143 validates them.
CREATE TABLE "credit_balance_transactions" (
	"id" text PRIMARY KEY NOT NULL,
	"public_id" text NOT NULL,
	"merchant_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"credit_type_id" text NOT NULL,
	"credit_grant_id" text NOT NULL,
	"credit_reservation_id" text NOT NULL,
	"type" text NOT NULL,
	"amount" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "credit_balance_transactions_public_id_key" UNIQUE("public_id"),
	CONSTRAINT "credit_balance_transactions_reservation_grant_type_key" UNIQUE("credit_reservation_id","credit_grant_id","type"),
	CONSTRAINT "credit_balance_transactions_amount_check" CHECK (amount ~ '^[1-9][0-9]*$'),
	CONSTRAINT "credit_balance_transactions_type_check" CHECK (type in ('reservation', 'settlement', 'release', 'debit'))
);
--> statement-breakpoint
CREATE TABLE "credit_reservations" (
	"id" text PRIMARY KEY NOT NULL,
	"public_id" text NOT NULL,
	"merchant_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"credit_type_id" text NOT NULL,
	"amount" text NOT NULL,
	"amount_settled" text,
	"status" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "credit_reservations_public_id_key" UNIQUE("public_id"),
	CONSTRAINT "credit_reservations_id_merchant_id_key" UNIQUE("id","merchant_id"),
	CONSTRAINT "credit_reservations_merchant_idempotency_key_key" UNIQUE("merchant_id","idempotency_key"),
	CONSTRAINT "credit_reservations_amount_check" CHECK (amount ~ '^[1-9][0-9]*$'),
	CONSTRAINT "credit_reservations_amount_settled_check" CHECK (amount_settled is null or ((amount_settled = '0' or amount_settled ~ '^[1-9][0-9]*$') and amount_settled::numeric <= amount::numeric)),
	CONSTRAINT "credit_reservations_status_check" CHECK (status in ('held', 'settled', 'released', 'expired')),
	CONSTRAINT "credit_reservations_settled_check" CHECK ((status = 'settled') = (amount_settled is not null)),
	CONSTRAINT "credit_reservations_closed_check" CHECK ((status = 'held') = (closed_at is null)),
	CONSTRAINT "credit_reservations_idempotency_key_check" CHECK (char_length(idempotency_key) between 1 and 255),
	CONSTRAINT "credit_reservations_metadata_check" CHECK (jsonb_typeof("credit_reservations"."metadata") = 'object')
);
--> statement-breakpoint
ALTER TABLE "events" DROP CONSTRAINT "events_type_check";--> statement-breakpoint
ALTER TABLE "webhook_endpoints" DROP CONSTRAINT "webhook_endpoints_enabled_events_check";--> statement-breakpoint
ALTER TABLE "credit_balance_transactions" ADD CONSTRAINT "credit_balance_transactions_customer_fkey" FOREIGN KEY ("customer_id","merchant_id") REFERENCES "public"."customers"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_balance_transactions" ADD CONSTRAINT "credit_balance_transactions_credit_type_fkey" FOREIGN KEY ("credit_type_id","merchant_id") REFERENCES "public"."credit_types"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_balance_transactions" ADD CONSTRAINT "credit_balance_transactions_credit_grant_fkey" FOREIGN KEY ("credit_grant_id") REFERENCES "public"."credit_grants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_balance_transactions" ADD CONSTRAINT "credit_balance_transactions_reservation_fkey" FOREIGN KEY ("credit_reservation_id","merchant_id") REFERENCES "public"."credit_reservations"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_reservations" ADD CONSTRAINT "credit_reservations_customer_fkey" FOREIGN KEY ("customer_id","merchant_id") REFERENCES "public"."customers"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_reservations" ADD CONSTRAINT "credit_reservations_credit_type_fkey" FOREIGN KEY ("credit_type_id","merchant_id") REFERENCES "public"."credit_types"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "credit_balance_transactions_merchant_id_id_idx" ON "credit_balance_transactions" USING btree ("merchant_id","id");--> statement-breakpoint
CREATE INDEX "credit_balance_transactions_grant_type_idx" ON "credit_balance_transactions" USING btree ("credit_grant_id","type");--> statement-breakpoint
CREATE INDEX "credit_balance_transactions_customer_credit_type_idx" ON "credit_balance_transactions" USING btree ("customer_id","credit_type_id","id");--> statement-breakpoint
CREATE INDEX "credit_reservations_merchant_id_id_idx" ON "credit_reservations" USING btree ("merchant_id","id");--> statement-breakpoint
CREATE INDEX "credit_reservations_customer_credit_type_idx" ON "credit_reservations" USING btree ("customer_id","credit_type_id","id");--> statement-breakpoint
CREATE INDEX "credit_reservations_held_expires_at_idx" ON "credit_reservations" USING btree ("expires_at") WHERE status = 'held';--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_type_check" CHECK (type in ('payment_intent.created', 'payment_intent.requires_action', 'payment_intent.processing', 'payment_intent.amount_capturable_updated', 'payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.canceled', 'charge.refunded', 'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed', 'charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated', 'refund.created', 'refund.updated', 'refund.failed', 'customer.created', 'customer.updated', 'customer.deleted', 'payment_method.attached', 'payment_method.detached', 'payment_method.updated', 'setup_intent.created', 'setup_intent.requires_action', 'setup_intent.succeeded', 'setup_intent.setup_failed', 'setup_intent.canceled', 'connected_account.updated', 'product.created', 'product.updated', 'product.deleted', 'price.created', 'price.updated', 'coupon.created', 'coupon.updated', 'coupon.deleted', 'promotion_code.created', 'promotion_code.updated', 'account.updated', 'application_fee.created', 'application_fee.refunded', 'payout.created', 'payout.updated', 'payout.paid', 'payout.failed', 'payout.canceled', 'balance.available', 'checkout.session.completed', 'checkout.session.expired', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'payment_link.created', 'payment_link.updated', 'reporting.report_run.succeeded', 'reporting.report_run.failed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'customer.subscription.trial_will_end', 'customer.subscription.paused', 'customer.subscription.resumed', 'invoice.created', 'invoice.updated', 'invoice.deleted', 'invoice.finalized', 'invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required', 'invoice.voided', 'invoice.marked_uncollectible', 'invoice.upcoming', 'invoice.sent', 'invoiceitem.created', 'invoiceitem.deleted', 'credit_note.created', 'credit_note.updated', 'credit_note.voided', 'test_helpers.test_clock.created', 'test_helpers.test_clock.advancing', 'test_helpers.test_clock.ready', 'test_helpers.test_clock.deleted', 'billing.meter.created', 'billing.meter.updated', 'billing.meter.deactivated', 'billing.meter.reactivated', 'billing.credit_grant.created', 'billing.credit_grant.updated', 'billing.credit_reservation.created', 'billing.credit_reservation.updated', 'billing.credit_reservation.settled', 'billing.credit_reservation.released', 'billing.credit_reservation.expired', 'entitlements.active_entitlement_summary.updated', 'billing_portal.configuration.created', 'billing_portal.configuration.updated', 'billing_portal.session.created', 'quote.created', 'quote.finalized', 'quote.accepted', 'quote.canceled', 'review.opened', 'review.closed', 'tax.assessment.created', 'tax.review_item.created', 'tax.review_item.updated', 'identity.verification_session.created', 'identity.verification_session.processing', 'identity.verification_session.verified', 'identity.verification_session.requires_input', 'identity.verification_session.canceled', 'identity.verification_session.redacted', 'terminal.reader.action_succeeded', 'terminal.reader.action_failed', 'catalog_change_proposal.created', 'catalog_change_proposal.approved', 'catalog_change_proposal.rejected', 'catalog_change_proposal.expired', 'webhook_endpoint.test')) NOT VALID;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_enabled_events_check" CHECK (cardinality(enabled_events) >= 1 and enabled_events <@ ARRAY['*', 'payment_intent.created', 'payment_intent.requires_action', 'payment_intent.processing', 'payment_intent.amount_capturable_updated', 'payment_intent.succeeded', 'payment_intent.payment_failed', 'payment_intent.canceled', 'charge.refunded', 'charge.dispute.created', 'charge.dispute.updated', 'charge.dispute.closed', 'charge.dispute.funds_withdrawn', 'charge.dispute.funds_reinstated', 'refund.created', 'refund.updated', 'refund.failed', 'customer.created', 'customer.updated', 'customer.deleted', 'payment_method.attached', 'payment_method.detached', 'payment_method.updated', 'setup_intent.created', 'setup_intent.requires_action', 'setup_intent.succeeded', 'setup_intent.setup_failed', 'setup_intent.canceled', 'connected_account.updated', 'product.created', 'product.updated', 'product.deleted', 'price.created', 'price.updated', 'coupon.created', 'coupon.updated', 'coupon.deleted', 'promotion_code.created', 'promotion_code.updated', 'account.updated', 'application_fee.created', 'application_fee.refunded', 'payout.created', 'payout.updated', 'payout.paid', 'payout.failed', 'payout.canceled', 'balance.available', 'checkout.session.completed', 'checkout.session.expired', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'payment_link.created', 'payment_link.updated', 'reporting.report_run.succeeded', 'reporting.report_run.failed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted', 'customer.subscription.trial_will_end', 'customer.subscription.paused', 'customer.subscription.resumed', 'invoice.created', 'invoice.updated', 'invoice.deleted', 'invoice.finalized', 'invoice.paid', 'invoice.payment_failed', 'invoice.payment_action_required', 'invoice.voided', 'invoice.marked_uncollectible', 'invoice.upcoming', 'invoice.sent', 'invoiceitem.created', 'invoiceitem.deleted', 'credit_note.created', 'credit_note.updated', 'credit_note.voided', 'test_helpers.test_clock.created', 'test_helpers.test_clock.advancing', 'test_helpers.test_clock.ready', 'test_helpers.test_clock.deleted', 'billing.meter.created', 'billing.meter.updated', 'billing.meter.deactivated', 'billing.meter.reactivated', 'billing.credit_grant.created', 'billing.credit_grant.updated', 'billing.credit_reservation.created', 'billing.credit_reservation.updated', 'billing.credit_reservation.settled', 'billing.credit_reservation.released', 'billing.credit_reservation.expired', 'entitlements.active_entitlement_summary.updated', 'billing_portal.configuration.created', 'billing_portal.configuration.updated', 'billing_portal.session.created', 'quote.created', 'quote.finalized', 'quote.accepted', 'quote.canceled', 'review.opened', 'review.closed', 'tax.assessment.created', 'tax.review_item.created', 'tax.review_item.updated', 'identity.verification_session.created', 'identity.verification_session.processing', 'identity.verification_session.verified', 'identity.verification_session.requires_input', 'identity.verification_session.canceled', 'identity.verification_session.redacted', 'terminal.reader.action_succeeded', 'terminal.reader.action_failed', 'catalog_change_proposal.created', 'catalog_change_proposal.approved', 'catalog_change_proposal.rejected', 'catalog_change_proposal.expired']::text[]) NOT VALID;