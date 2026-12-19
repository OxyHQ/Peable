-- oxy:deploy-phase=pre
-- The EU right of withdrawal (ADR 0027 D9): immediate_performance_consents (a
-- payer's immediate-performance request, copied from its Checkout Session onto
-- the payment and the subscription) and withdrawals (wdr_). Two new tables and
-- their references; nothing existing changes shape.
CREATE TABLE "immediate_performance_consents" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"checkout_session_id" text NOT NULL,
	"payment_intent_id" text NOT NULL,
	"subscription_id" text,
	"terms_version" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "immediate_performance_consents_checkout_session_key" UNIQUE("checkout_session_id"),
	CONSTRAINT "immediate_performance_consents_payment_intent_key" UNIQUE("payment_intent_id"),
	CONSTRAINT "immediate_performance_consents_subscription_key" UNIQUE("subscription_id"),
	CONSTRAINT "immediate_performance_consents_terms_version_check" CHECK (terms_version ~ '^[A-Za-z0-9._-]{1,80}$')
);
--> statement-breakpoint
CREATE TABLE "withdrawals" (
	"id" text PRIMARY KEY NOT NULL,
	"public_id" text NOT NULL,
	"merchant_id" text NOT NULL,
	"subscription_id" text,
	"checkout_session_id" text,
	"payment_intent_id" text NOT NULL,
	"invoice_id" text,
	"credit_note_id" text,
	"refund_id" text,
	"amount" text NOT NULL,
	"currency" text NOT NULL,
	"terms_version" text,
	"accepted_at" timestamp with time zone,
	"requested_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "withdrawals_public_id_key" UNIQUE("public_id"),
	CONSTRAINT "withdrawals_subscription_key" UNIQUE("subscription_id"),
	CONSTRAINT "withdrawals_checkout_session_key" UNIQUE("checkout_session_id"),
	CONSTRAINT "withdrawals_object_check" CHECK ((subscription_id is null) <> (checkout_session_id is null) and (subscription_id is null or invoice_id is not null) and (checkout_session_id is null or (invoice_id is null and credit_note_id is null))),
	CONSTRAINT "withdrawals_amount_check" CHECK (amount ~ '^(0|[1-9][0-9]*)$' and (amount = '0') = (refund_id is null)),
	CONSTRAINT "withdrawals_currency_check" CHECK (currency in ('FAIR', 'EUR', 'USD', 'GBP', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'CAD', 'AUD', 'JPY')),
	CONSTRAINT "withdrawals_immediate_performance_check" CHECK ((terms_version is null) = (accepted_at is null) and (terms_version is null or terms_version ~ '^[A-Za-z0-9._-]{1,80}$'))
);
--> statement-breakpoint
ALTER TABLE "immediate_performance_consents" ADD CONSTRAINT "immediate_performance_consents_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "immediate_performance_consents" ADD CONSTRAINT "immediate_performance_consents_checkout_session_id_checkout_sessions_id_fk" FOREIGN KEY ("checkout_session_id") REFERENCES "public"."checkout_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "immediate_performance_consents" ADD CONSTRAINT "immediate_performance_consents_payment_intent_id_payment_intents_id_fk" FOREIGN KEY ("payment_intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "immediate_performance_consents" ADD CONSTRAINT "immediate_performance_consents_subscription_fkey" FOREIGN KEY ("subscription_id","merchant_id") REFERENCES "public"."subscriptions"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_checkout_session_id_checkout_sessions_id_fk" FOREIGN KEY ("checkout_session_id") REFERENCES "public"."checkout_sessions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_payment_intent_id_payment_intents_id_fk" FOREIGN KEY ("payment_intent_id") REFERENCES "public"."payment_intents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_credit_note_id_credit_notes_id_fk" FOREIGN KEY ("credit_note_id") REFERENCES "public"."credit_notes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_refund_id_refunds_id_fk" FOREIGN KEY ("refund_id") REFERENCES "public"."refunds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "withdrawals" ADD CONSTRAINT "withdrawals_subscription_fkey" FOREIGN KEY ("subscription_id","merchant_id") REFERENCES "public"."subscriptions"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "withdrawals_merchant_id_id_idx" ON "withdrawals" USING btree ("merchant_id","id");