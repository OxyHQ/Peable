-- oxy:deploy-phase=pre
-- Pin each new card charge to its owner. Add the foreign key and checks
-- without scanning the hot table. The post-deploy migration validates both.
ALTER TABLE "payment_intents" DROP CONSTRAINT "payment_intents_destination_fields_check";--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "charge_account_id" text;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD COLUMN "platform_own_sale" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_charge_account_merchant_fkey" FOREIGN KEY ("charge_account_id","merchant_id") REFERENCES "public"."connected_accounts"("id","merchant_id") ON DELETE restrict ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_direct_charge_check" CHECK ((charge_account_id is null or (rail = 'card' and transfer_destination_id is null and transfer_amount is null and on_behalf_of_id is null and not platform_own_sale))
          and (not platform_own_sale or (rail = 'card' and transfer_destination_id is null and transfer_amount is null and on_behalf_of_id is null and application_fee_amount is null))) NOT VALID;--> statement-breakpoint
ALTER TABLE "payment_intents" ADD CONSTRAINT "payment_intents_destination_fields_check" CHECK ((rail = 'card' or (transfer_destination_id is null and on_behalf_of_id is null and application_fee_amount is null and transfer_amount is null))
          and (application_fee_amount is null or transfer_destination_id is not null or charge_account_id is not null)
          and (transfer_amount is null or transfer_destination_id is not null)
          and (application_fee_amount is null or transfer_amount is null)
          and (application_fee_amount is null or (application_fee_amount ~ '^(0|[1-9][0-9]*)$' and application_fee_amount::numeric <= amount::numeric))
          and (transfer_amount is null or (transfer_amount ~ '^(0|[1-9][0-9]*)$' and transfer_amount::numeric <= amount::numeric))) NOT VALID;
