import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  unique,
} from 'drizzle-orm/pg-core';
import { createdAt, generatedId, inList, timestamptz, updatedAt } from '@oxy.so/db';
import { customers } from './customers';
import { merchants } from './merchants';
import {
  CREDIT_GRANT_CATEGORIES,
  CREDIT_GRANT_PRIORITY,
  CREDIT_GRANT_SOURCE_TYPES,
} from './valueSets';

/**
 * Billing credits (ADR 0027 D6): app units a customer is granted, never money.
 * See CONVENTIONS.md §Billing credits.
 */

const emptyMetadata = sql`'{}'::jsonb`;

/** A credit type (`crtyp_…`): the unit an app counts its credits in. `lookup_key` is never reused. */
export const creditTypes = pgTable(
  'credit_types',
  {
    id: generatedId(),
    publicId: text().notNull(),
    merchantId: text()
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    lookupKey: text().notNull(),
    name: text().notNull(),
    metadata: jsonb().$type<Record<string, string>>().notNull().default(emptyMetadata),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('credit_types_public_id_key').on(table.publicId),
    unique('credit_types_id_merchant_id_key').on(table.id, table.merchantId),
    unique('credit_types_merchant_lookup_key_key').on(table.merchantId, table.lookupKey),
    index('credit_types_merchant_id_id_idx').on(table.merchantId, table.id),
    check('credit_types_lookup_key_check', sql.raw(`lookup_key ~ '^[A-Za-z0-9_.:-]{1,80}$'`)),
    check('credit_types_name_check', sql.raw(`char_length(name) between 1 and 80`)),
    check('credit_types_metadata_check', sql`jsonb_typeof(${table.metadata}) = 'object'`),
  ],
);

/**
 * A credit grant (`credgr_…`): `amount` units of a credit type for a customer,
 * live from `effective_at` until `expires_at` unless `voided_at`.
 *
 * `amount` never changes. Spending (the next slice's reservations) is recorded
 * against a grant elsewhere, so a grant that lapses takes only its unspent
 * remainder with it. `source_type` says what created it; the invoice-line and
 * subscription-period sources add their own reference columns beside it.
 */
export const creditGrants = pgTable(
  'credit_grants',
  {
    id: generatedId(),
    publicId: text().notNull(),
    merchantId: text().notNull(),
    customerId: text().notNull(),
    creditTypeId: text().notNull(),
    amount: text().notNull(),
    category: text().notNull(),
    effectiveAt: timestamptz().notNull(),
    expiresAt: timestamptz(),
    priority: integer().notNull().default(CREDIT_GRANT_PRIORITY.default),
    name: text(),
    sourceType: text().notNull(),
    metadata: jsonb().$type<Record<string, string>>().notNull().default(emptyMetadata),
    voidedAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('credit_grants_public_id_key').on(table.publicId),
    foreignKey({
      name: 'credit_grants_customer_fkey',
      columns: [table.customerId, table.merchantId],
      foreignColumns: [customers.id, customers.merchantId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_grants_credit_type_fkey',
      columns: [table.creditTypeId, table.merchantId],
      foreignColumns: [creditTypes.id, creditTypes.merchantId],
    }).onDelete('restrict'),
    index('credit_grants_merchant_id_id_idx').on(table.merchantId, table.id),
    index('credit_grants_customer_credit_type_idx').on(
      table.customerId,
      table.creditTypeId,
      table.id,
    ),
    // Positive, one spelling: a grant of nothing is not a grant.
    check('credit_grants_amount_check', sql.raw(`amount ~ '^[1-9][0-9]*$'`)),
    check(
      'credit_grants_category_check',
      sql.raw(`category in (${inList(CREDIT_GRANT_CATEGORIES)})`),
    ),
    check(
      'credit_grants_source_type_check',
      sql.raw(`source_type in (${inList(CREDIT_GRANT_SOURCE_TYPES)})`),
    ),
    check(
      'credit_grants_priority_check',
      sql.raw(`priority between ${CREDIT_GRANT_PRIORITY.min} and ${CREDIT_GRANT_PRIORITY.max}`),
    ),
    check(
      'credit_grants_name_check',
      sql.raw(`name is null or char_length(name) between 1 and 100`),
    ),
    check('credit_grants_metadata_check', sql`jsonb_typeof(${table.metadata}) = 'object'`),
  ],
);
