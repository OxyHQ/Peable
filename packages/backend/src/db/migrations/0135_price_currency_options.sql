-- oxy:deploy-phase=pre
-- A price's currency_options (ADR 0027 D10, Stripe's multi-currency prices):
-- what a price charges in another currency, one row per (price, currency).
-- A new table; its reference into prices is added with it while it is empty.
CREATE TABLE "price_currency_options" (
	"price_id" text NOT NULL,
	"currency" text NOT NULL,
	"unit_amount" text NOT NULL,
	"tax_behavior" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "price_currency_options_pkey" PRIMARY KEY("price_id","currency"),
	CONSTRAINT "price_currency_options_currency_check" CHECK (currency in ('EUR', 'USD', 'GBP', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'CAD', 'AUD', 'JPY')),
	CONSTRAINT "price_currency_options_unit_amount_check" CHECK (unit_amount ~ '^(0|[1-9][0-9]*)$'),
	CONSTRAINT "price_currency_options_tax_behavior_check" CHECK (tax_behavior in ('inclusive', 'exclusive', 'unspecified'))
);
--> statement-breakpoint
ALTER TABLE "price_currency_options" ADD CONSTRAINT "price_currency_options_price_fkey" FOREIGN KEY ("price_id") REFERENCES "public"."prices"("id") ON DELETE restrict ON UPDATE no action;