-- oxy:deploy-phase=pre
-- ADR 0027 D4: a customer is an Oxy account. A nullable column (catalog-only),
-- one live customer per account per merchant, and its length CHECK. customers
-- is not a hot table; every existing row is NULL, so the CHECK scan is trivial.
ALTER TABLE "customers" ADD COLUMN "oxy_account_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "customers_merchant_id_oxy_account_id_key" ON "customers" USING btree ("merchant_id","oxy_account_id") WHERE "customers"."oxy_account_id" is not null and "customers"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "customers" ADD CONSTRAINT "customers_oxy_account_id_check" CHECK ("customers"."oxy_account_id" is null or length("customers"."oxy_account_id") between 1 and 128);