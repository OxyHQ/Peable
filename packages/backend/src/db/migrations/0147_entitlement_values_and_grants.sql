-- oxy:deploy-phase=pre
-- Entitlement values and time-boxed grants (ADR 0027 D5): a feature's
-- value_type/combination, an attachment's value and duration, the summary's
-- feature_values and next_action_at (additive columns with constant defaults:
-- no rewrite), and entitlement_grants (new table). The CHECKs added to
-- entitlement_features and product_features scan tables of a few rows (one per
-- feature, one per attachment), every existing row already satisfying them;
-- the partial index is on customer_entitlement_summaries (one row per entitled
-- customer). Old code ignores every new column.
CREATE TABLE "entitlement_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"customer_id" text NOT NULL,
	"feature_id" text NOT NULL,
	"source_type" text NOT NULL,
	"checkout_session_line_item_id" text,
	"invoice_line_item_id" text,
	"value" text,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "entitlement_grants_checkout_line_feature_key" UNIQUE("checkout_session_line_item_id","feature_id"),
	CONSTRAINT "entitlement_grants_invoice_line_feature_key" UNIQUE("invoice_line_item_id","feature_id"),
	CONSTRAINT "entitlement_grants_source_check" CHECK (source_type in ('checkout_session_line_item', 'invoice_line_item') and (checkout_session_line_item_id is not null) = (source_type = 'checkout_session_line_item') and (invoice_line_item_id is not null) = (source_type = 'invoice_line_item')),
	CONSTRAINT "entitlement_grants_value_check" CHECK (value is null or value = '0' or value ~ '^[1-9][0-9]*$'),
	CONSTRAINT "entitlement_grants_period_check" CHECK (ends_at > starts_at)
);
--> statement-breakpoint
ALTER TABLE "customer_entitlement_summaries" ADD COLUMN "feature_values" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "customer_entitlement_summaries" ADD COLUMN "next_action_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "entitlement_features" ADD COLUMN "value_type" text DEFAULT 'boolean' NOT NULL;--> statement-breakpoint
ALTER TABLE "entitlement_features" ADD COLUMN "combination" text;--> statement-breakpoint
ALTER TABLE "product_features" ADD COLUMN "value" text;--> statement-breakpoint
ALTER TABLE "product_features" ADD COLUMN "duration_interval" text;--> statement-breakpoint
ALTER TABLE "product_features" ADD COLUMN "duration_interval_count" integer;--> statement-breakpoint
ALTER TABLE "entitlement_grants" ADD CONSTRAINT "entitlement_grants_customer_fkey" FOREIGN KEY ("customer_id","merchant_id") REFERENCES "public"."customers"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlement_grants" ADD CONSTRAINT "entitlement_grants_checkout_line_fkey" FOREIGN KEY ("checkout_session_line_item_id") REFERENCES "public"."checkout_session_line_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlement_grants" ADD CONSTRAINT "entitlement_grants_invoice_line_fkey" FOREIGN KEY ("invoice_line_item_id") REFERENCES "public"."invoice_line_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "entitlement_grants" ADD CONSTRAINT "entitlement_grants_feature_fkey" FOREIGN KEY ("feature_id","merchant_id") REFERENCES "public"."entitlement_features"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "entitlement_grants_customer_ends_at_idx" ON "entitlement_grants" USING btree ("customer_id","ends_at");--> statement-breakpoint
CREATE INDEX "customer_entitlement_summaries_next_action_at_idx" ON "customer_entitlement_summaries" USING btree ("next_action_at") WHERE "customer_entitlement_summaries"."next_action_at" is not null;--> statement-breakpoint
ALTER TABLE "entitlement_features" ADD CONSTRAINT "entitlement_features_value_type_check" CHECK (value_type in ('boolean', 'quantity') and (combination is null or combination in ('max', 'sum')) and ((value_type = 'quantity') = (combination is not null)));--> statement-breakpoint
ALTER TABLE "product_features" ADD CONSTRAINT "product_features_value_check" CHECK (value is null or value = '0' or value ~ '^[1-9][0-9]{0,17}$');--> statement-breakpoint
ALTER TABLE "product_features" ADD CONSTRAINT "product_features_duration_check" CHECK ((duration_interval is null) = (duration_interval_count is null) and (duration_interval is null or duration_interval in ('day', 'week', 'month', 'year')) and (duration_interval_count is null or duration_interval_count >= 1));