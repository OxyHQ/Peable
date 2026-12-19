import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, unique } from 'drizzle-orm/pg-core';
import { createdAt, generatedId, inList, timestamptz } from '@oxy.so/db';
import { entitlementFeatures, invoiceLineItems } from './billingEngine';
import { checkoutSessionLineItems } from './checkout';
import { customers } from './customers';
import { ENTITLEMENT_GRANT_SOURCE_TYPES } from './valueSets';

/**
 * An entitlement grant (ADR 0027 D5): a feature a customer holds for a fixed
 * time because they PAID for a one-time price whose product grants it with a
 * `duration` — a 30-day pass. Internal (no public id): the wire shows only the
 * active entitlement it contributes to.
 *
 * - **One grant per source line and feature**, for ever
 *   (`…_checkout_line_feature_key`, `…_invoice_line_feature_key`): the insert is
 *   `ON CONFLICT DO NOTHING`, so completing the same purchase twice grants once.
 * - **`source_type` names exactly one reference** (`…_source_check`).
 * - **Live** = `ended_at is null and starts_at <= now < ends_at` on the
 *   customer's clock. `ended_at` is written once, by a refund that ends the
 *   purchase; nothing else changes a grant.
 * - **`value`** is the grant's contribution to a `quantity` feature (the
 *   attachment's value, times the line's quantity for `sum`), NULL for a
 *   `boolean` one. Not money: not the base-unit money pattern.
 * - **Same-merchant references are composite** with `merchant_id`; the line
 *   references are plain (neither line table has an `(id, merchant_id)` key,
 *   and the grant copies the line's own merchant).
 */
export const entitlementGrants = pgTable(
  'entitlement_grants',
  {
    id: generatedId(),
    merchantId: text().notNull(),
    customerId: text().notNull(),
    featureId: text().notNull(),
    sourceType: text().notNull(),
    checkoutSessionLineItemId: text(),
    invoiceLineItemId: text(),
    value: text(),
    startsAt: timestamptz().notNull(),
    endsAt: timestamptz().notNull(),
    endedAt: timestamptz(),
    createdAt: createdAt(),
  },
  (table) => [
    foreignKey({
      name: 'entitlement_grants_customer_fkey',
      columns: [table.customerId, table.merchantId],
      foreignColumns: [customers.id, customers.merchantId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'entitlement_grants_checkout_line_fkey',
      columns: [table.checkoutSessionLineItemId],
      foreignColumns: [checkoutSessionLineItems.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'entitlement_grants_invoice_line_fkey',
      columns: [table.invoiceLineItemId],
      foreignColumns: [invoiceLineItems.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'entitlement_grants_feature_fkey',
      columns: [table.featureId, table.merchantId],
      foreignColumns: [entitlementFeatures.id, entitlementFeatures.merchantId],
    }).onDelete('restrict'),
    unique('entitlement_grants_checkout_line_feature_key').on(
      table.checkoutSessionLineItemId,
      table.featureId,
    ),
    unique('entitlement_grants_invoice_line_feature_key').on(
      table.invoiceLineItemId,
      table.featureId,
    ),
    index('entitlement_grants_customer_ends_at_idx').on(table.customerId, table.endsAt),
    check(
      'entitlement_grants_source_check',
      sql.raw(
        `source_type in (${inList(ENTITLEMENT_GRANT_SOURCE_TYPES)}) and (checkout_session_line_item_id is not null) = (source_type = 'checkout_session_line_item') and (invoice_line_item_id is not null) = (source_type = 'invoice_line_item')`,
      ),
    ),
    check(
      'entitlement_grants_value_check',
      sql.raw(`value is null or value = '0' or value ~ '^[1-9][0-9]*$'`),
    ),
    check('entitlement_grants_period_check', sql.raw('ends_at > starts_at')),
  ],
);
