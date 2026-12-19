-- oxy:deploy-phase=pre
-- Paid credits follow the money both ways (ADR 0027 D6): credit_grant_voids, a
-- new table recording what each refund, credit note or lost dispute voided of
-- each paid credit grant, so a refund that fails, a credit note voided or a
-- dispute won restores exactly that. A new table only: the running image never
-- reads it, and the foreign keys to existing tables validate an empty table.
CREATE TABLE "credit_grant_voids" (
	"id" text PRIMARY KEY NOT NULL,
	"credit_grant_id" text NOT NULL,
	"source_type" text NOT NULL,
	"refund_id" text,
	"credit_note_id" text,
	"dispute_id" text,
	"amount" text NOT NULL,
	"voids_grant" boolean DEFAULT false NOT NULL,
	"restored_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "credit_grant_voids_grant_source_key" UNIQUE NULLS NOT DISTINCT("credit_grant_id","refund_id","credit_note_id","dispute_id"),
	CONSTRAINT "credit_grant_voids_source_type_check" CHECK (source_type in ('refund', 'credit_note', 'dispute')),
	CONSTRAINT "credit_grant_voids_source_check" CHECK ((source_type = 'refund') = (refund_id is not null) and (source_type = 'credit_note') = (credit_note_id is not null) and (source_type = 'dispute') = (dispute_id is not null)),
	CONSTRAINT "credit_grant_voids_amount_check" CHECK (amount = '0' or amount ~ '^[1-9][0-9]*$')
);
--> statement-breakpoint
ALTER TABLE "credit_grant_voids" ADD CONSTRAINT "credit_grant_voids_credit_grant_fkey" FOREIGN KEY ("credit_grant_id") REFERENCES "public"."credit_grants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_grant_voids" ADD CONSTRAINT "credit_grant_voids_refund_fkey" FOREIGN KEY ("refund_id") REFERENCES "public"."refunds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_grant_voids" ADD CONSTRAINT "credit_grant_voids_credit_note_fkey" FOREIGN KEY ("credit_note_id") REFERENCES "public"."credit_notes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_grant_voids" ADD CONSTRAINT "credit_grant_voids_dispute_fkey" FOREIGN KEY ("dispute_id") REFERENCES "public"."disputes"("id") ON DELETE restrict ON UPDATE no action;