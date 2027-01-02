-- oxy:deploy-phase=pre
-- The dedicated receive key of an Oxy account with no identity key (ADR 0002, amended 2027-01-02): a PUBLIC key its
-- owner made on their own device, write-once, unique. A new table nothing reads yet, so the previous image keeps serving.
CREATE TABLE "account_receive_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"oxy_user_id" text NOT NULL,
	"public_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "account_receive_keys_public_key_check" CHECK (public_key ~ '^0[23][0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "account_receive_keys_oxy_user_id_key" ON "account_receive_keys" USING btree ("oxy_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "account_receive_keys_public_key_key" ON "account_receive_keys" USING btree ("public_key");