-- oxy:deploy-phase=pre
-- ADR 0027 D2: the app scope that owns a product or a credit type on the Oxy
-- merchant. Nullable columns (catalog-only), partial indexes and the slug
-- CHECKs. Neither table is hot; every existing row is NULL, so the scans are trivial.
ALTER TABLE "credit_types" ADD COLUMN "app" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "app" text;--> statement-breakpoint
CREATE INDEX "credit_types_merchant_id_app_idx" ON "credit_types" USING btree ("merchant_id","app","id") WHERE "credit_types"."app" is not null;--> statement-breakpoint
CREATE INDEX "products_merchant_id_app_idx" ON "products" USING btree ("merchant_id","app","id") WHERE "products"."app" is not null;--> statement-breakpoint
ALTER TABLE "credit_types" ADD CONSTRAINT "credit_types_app_check" CHECK (app is null or app ~ '^[a-z][a-z0-9_]{1,31}$');--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_app_check" CHECK (app is null or app ~ '^[a-z][a-z0-9_]{1,31}$');