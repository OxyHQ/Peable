-- oxy:deploy-phase=pre
-- Paid credit grants (ADR 0027 D6, slice 3), part 1 of 2: price_credit_grants
-- (a new table: what a price grants when paid) and, on credit_grants, the paid
-- line a grant came from (source_invoice_line_item_id,
-- source_checkout_session_line_item_id, each unique: a line grants once) and
-- amount_voided (what a refund or credit note took back). New nullable or
-- defaulted columns only. The foreign keys and CHECKs on the existing
-- credit_grants table are added NOT VALID by hand; 0146 validates them.
CREATE TABLE "price_credit_grants" (
	"price_id" text NOT NULL,
	"merchant_id" text NOT NULL,
	"credit_type_id" text NOT NULL,
	"amount" text NOT NULL,
	"category" text NOT NULL,
	"expires_after_interval" text,
	"expires_after_interval_count" integer,
	"priority" integer DEFAULT 50 NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "price_credit_grants_pkey" PRIMARY KEY("price_id"),
	CONSTRAINT "price_credit_grants_amount_check" CHECK (amount ~ '^[1-9][0-9]*$'),
	CONSTRAINT "price_credit_grants_category_check" CHECK (category in ('paid', 'promotional')),
	CONSTRAINT "price_credit_grants_expires_after_check" CHECK ((expires_after_interval is null) = (expires_after_interval_count is null) and (expires_after_interval is null or expires_after_interval in ('day', 'week', 'month', 'year')) and (expires_after_interval_count is null or expires_after_interval_count between 1 and case expires_after_interval when 'day' then 1095 when 'week' then 156 when 'month' then 36 else 3 end)),
	CONSTRAINT "price_credit_grants_priority_check" CHECK (priority between 0 and 100)
);
--> statement-breakpoint
ALTER TABLE "credit_grants" DROP CONSTRAINT "credit_grants_source_type_check";--> statement-breakpoint
ALTER TABLE "credit_grants" ADD COLUMN "source_invoice_line_item_id" text;--> statement-breakpoint
ALTER TABLE "credit_grants" ADD COLUMN "source_checkout_session_line_item_id" text;--> statement-breakpoint
ALTER TABLE "credit_grants" ADD COLUMN "amount_voided" text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "price_credit_grants" ADD CONSTRAINT "price_credit_grants_price_fkey" FOREIGN KEY ("price_id","merchant_id") REFERENCES "public"."prices"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_credit_grants" ADD CONSTRAINT "price_credit_grants_credit_type_fkey" FOREIGN KEY ("credit_type_id","merchant_id") REFERENCES "public"."credit_types"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_grants" ADD CONSTRAINT "credit_grants_source_invoice_line_item_fkey" FOREIGN KEY ("source_invoice_line_item_id") REFERENCES "public"."invoice_line_items"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "credit_grants" ADD CONSTRAINT "credit_grants_source_checkout_session_line_item_fkey" FOREIGN KEY ("source_checkout_session_line_item_id") REFERENCES "public"."checkout_session_line_items"("id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_grants_source_invoice_line_item_key" ON "credit_grants" USING btree ("source_invoice_line_item_id") WHERE "credit_grants"."source_invoice_line_item_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_grants_source_checkout_session_line_item_key" ON "credit_grants" USING btree ("source_checkout_session_line_item_id") WHERE "credit_grants"."source_checkout_session_line_item_id" is not null;--> statement-breakpoint
ALTER TABLE "credit_grants" ADD CONSTRAINT "credit_grants_source_check" CHECK ((source_type = 'invoice_line_item') = (source_invoice_line_item_id is not null) and (source_type = 'checkout_session_line_item') = (source_checkout_session_line_item_id is not null)) NOT VALID;--> statement-breakpoint
ALTER TABLE "credit_grants" ADD CONSTRAINT "credit_grants_amount_voided_check" CHECK ((amount_voided = '0' or amount_voided ~ '^[1-9][0-9]*$') and amount_voided::numeric <= amount::numeric) NOT VALID;--> statement-breakpoint
ALTER TABLE "credit_grants" ADD CONSTRAINT "credit_grants_source_type_check" CHECK (source_type in ('api', 'invoice_line_item', 'checkout_session_line_item')) NOT VALID;