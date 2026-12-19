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
import { APP_SCOPE_SOURCE } from '@peable.to/contracts/vocabulary';
import { customers } from './customers';
import { merchants } from './merchants';
import {
  CREDIT_BALANCE_TRANSACTION_TYPES,
  CREDIT_GRANT_CATEGORIES,
  CREDIT_GRANT_PRIORITY,
  CREDIT_GRANT_SOURCE_TYPES,
  CREDIT_RESERVATION_STATUSES,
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
    /**
     * The app scope that owns the credit type on the Oxy merchant (ADR 0027
     * D2), as `products.app`. NULL for the merchant's own. Never changes.
     */
    app: text(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('credit_types_public_id_key').on(table.publicId),
    unique('credit_types_id_merchant_id_key').on(table.id, table.merchantId),
    unique('credit_types_merchant_lookup_key_key').on(table.merchantId, table.lookupKey),
    index('credit_types_merchant_id_id_idx').on(table.merchantId, table.id),
    index('credit_types_merchant_id_app_idx')
      .on(table.merchantId, table.app, table.id)
      .where(sql`${table.app} is not null`),
    check('credit_types_app_check', sql.raw(`app is null or app ~ '${APP_SCOPE_SOURCE}'`)),
    check('credit_types_lookup_key_check', sql.raw(`lookup_key ~ '^[A-Za-z0-9_.:-]{1,80}$'`)),
    check('credit_types_name_check', sql.raw(`char_length(name) between 1 and 80`)),
    check('credit_types_metadata_check', sql`jsonb_typeof(${table.metadata}) = 'object'`),
  ],
);

/**
 * A credit grant (`credgr_…`): `amount` units of a credit type for a customer,
 * live from `effective_at` until `expires_at` unless `voided_at`.
 *
 * `amount` never changes. Spending is recorded against a grant in
 * `credit_balance_transactions`, so a grant that lapses takes only its unspent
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

/**
 * A credit reservation (`crres_…`): `amount` units of one credit type held for
 * a customer until it is settled (`amount_settled` spent, the rest returned),
 * released or expired. What it holds from each grant is in
 * `credit_balance_transactions`; only `held` moves, by a CAS on `status`.
 *
 * `idempotency_key` is the app's key for the unit of work, unique per merchant
 * for ever: a reserve retried after a crash finds its reservation instead of
 * holding twice.
 */
export const creditReservations = pgTable(
  'credit_reservations',
  {
    id: generatedId(),
    publicId: text().notNull(),
    merchantId: text().notNull(),
    customerId: text().notNull(),
    creditTypeId: text().notNull(),
    amount: text().notNull(),
    amountSettled: text(),
    status: text().notNull(),
    idempotencyKey: text().notNull(),
    expiresAt: timestamptz().notNull(),
    closedAt: timestamptz(),
    metadata: jsonb().$type<Record<string, string>>().notNull().default(emptyMetadata),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('credit_reservations_public_id_key').on(table.publicId),
    unique('credit_reservations_id_merchant_id_key').on(table.id, table.merchantId),
    unique('credit_reservations_merchant_idempotency_key_key').on(
      table.merchantId,
      table.idempotencyKey,
    ),
    foreignKey({
      name: 'credit_reservations_customer_fkey',
      columns: [table.customerId, table.merchantId],
      foreignColumns: [customers.id, customers.merchantId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_reservations_credit_type_fkey',
      columns: [table.creditTypeId, table.merchantId],
      foreignColumns: [creditTypes.id, creditTypes.merchantId],
    }).onDelete('restrict'),
    index('credit_reservations_merchant_id_id_idx').on(table.merchantId, table.id),
    index('credit_reservations_customer_credit_type_idx').on(
      table.customerId,
      table.creditTypeId,
      table.id,
    ),
    // The sweep's and the lazy expiry's read: held reservations by expiry.
    index('credit_reservations_held_expires_at_idx')
      .on(table.expiresAt)
      .where(sql.raw(`status = 'held'`)),
    check('credit_reservations_amount_check', sql.raw(`amount ~ '^[1-9][0-9]*$'`)),
    // Not the money pattern on purpose (credits are not money): '0' or positive.
    check(
      'credit_reservations_amount_settled_check',
      sql.raw(
        `amount_settled is null or ((amount_settled = '0' or amount_settled ~ '^[1-9][0-9]*$') and amount_settled::numeric <= amount::numeric)`,
      ),
    ),
    check(
      'credit_reservations_status_check',
      sql.raw(`status in (${inList(CREDIT_RESERVATION_STATUSES)})`),
    ),
    // Settled ⟺ it says what it spent; held ⟺ it is not closed.
    check(
      'credit_reservations_settled_check',
      sql.raw(`(status = 'settled') = (amount_settled is not null)`),
    ),
    check('credit_reservations_closed_check', sql.raw(`(status = 'held') = (closed_at is null)`)),
    check(
      'credit_reservations_idempotency_key_check',
      sql.raw(`char_length(idempotency_key) between 1 and 255`),
    ),
    check('credit_reservations_metadata_check', sql`jsonb_typeof(${table.metadata}) = 'object'`),
  ],
);

/**
 * The credit ledger (`crbt_…`, Stripe's `credit_balance_transactions`): one
 * movement of a reservation against ONE grant, append-only. A grant's unspent
 * remainder is `amount` − Σ `settlement` − Σ `reservation` of its still-held
 * reservations; a `release` returns the rest of a hold (a release, a settle's
 * remainder, an expiry). One row per (reservation, grant, type).
 */
export const creditBalanceTransactions = pgTable(
  'credit_balance_transactions',
  {
    id: generatedId(),
    publicId: text().notNull(),
    merchantId: text().notNull(),
    customerId: text().notNull(),
    creditTypeId: text().notNull(),
    creditGrantId: text().notNull(),
    creditReservationId: text().notNull(),
    type: text().notNull(),
    amount: text().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique('credit_balance_transactions_public_id_key').on(table.publicId),
    unique('credit_balance_transactions_reservation_grant_type_key').on(
      table.creditReservationId,
      table.creditGrantId,
      table.type,
    ),
    foreignKey({
      name: 'credit_balance_transactions_customer_fkey',
      columns: [table.customerId, table.merchantId],
      foreignColumns: [customers.id, customers.merchantId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_balance_transactions_credit_type_fkey',
      columns: [table.creditTypeId, table.merchantId],
      foreignColumns: [creditTypes.id, creditTypes.merchantId],
    }).onDelete('restrict'),
    // The grant by its id alone: `credit_grants` has no `(id, merchant_id)` key,
    // and adding one to a live table is not worth a lock; the service takes
    // the grant from the reservation's own customer and credit type.
    foreignKey({
      name: 'credit_balance_transactions_credit_grant_fkey',
      columns: [table.creditGrantId],
      foreignColumns: [creditGrants.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_balance_transactions_reservation_fkey',
      columns: [table.creditReservationId, table.merchantId],
      foreignColumns: [creditReservations.id, creditReservations.merchantId],
    }).onDelete('restrict'),
    index('credit_balance_transactions_merchant_id_id_idx').on(table.merchantId, table.id),
    // A grant's sums: what it settled and what its reservations hold.
    index('credit_balance_transactions_grant_type_idx').on(table.creditGrantId, table.type),
    index('credit_balance_transactions_customer_credit_type_idx').on(
      table.customerId,
      table.creditTypeId,
      table.id,
    ),
    check('credit_balance_transactions_amount_check', sql.raw(`amount ~ '^[1-9][0-9]*$'`)),
    check(
      'credit_balance_transactions_type_check',
      sql.raw(`type in (${inList(CREDIT_BALANCE_TRANSACTION_TYPES)})`),
    ),
  ],
);
