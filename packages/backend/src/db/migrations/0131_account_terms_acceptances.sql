-- oxy:deploy-phase=pre
-- Merchant terms acceptance (ADR 0015 §1): evidence that an account holder
-- accepted the Peable Merchant Terms, the Peable Privacy Notice and Stripe's
-- Connected Account Agreement before their card account was opened. A new
-- table; its references into merchants and connected_accounts are added with it.
CREATE TABLE "account_terms_acceptances" (
	"id" text PRIMARY KEY NOT NULL,
	"merchant_id" text NOT NULL,
	"connected_account_id" text NOT NULL,
	"provider_account_id" text NOT NULL,
	"terms_version" text NOT NULL,
	"accepted_at" timestamp with time zone NOT NULL,
	"ip_hash" text,
	"user_agent" text,
	"accepted_by_oxy_user_id" text,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "account_terms_acceptances_account_version_key" UNIQUE("connected_account_id","terms_version"),
	CONSTRAINT "account_terms_acceptances_source_check" CHECK (source in ('dashboard', 'api')),
	CONSTRAINT "account_terms_acceptances_user_agent_length_check" CHECK ("account_terms_acceptances"."user_agent" is null or char_length("account_terms_acceptances"."user_agent") <= 512)
);
--> statement-breakpoint
ALTER TABLE "account_terms_acceptances" ADD CONSTRAINT "account_terms_acceptances_merchant_id_fkey" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_terms_acceptances" ADD CONSTRAINT "account_terms_acceptances_account_fkey" FOREIGN KEY ("connected_account_id","merchant_id") REFERENCES "public"."connected_accounts"("id","merchant_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_terms_acceptances_merchant_id_idx" ON "account_terms_acceptances" USING btree ("merchant_id");