import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { createdAt, generatedId, inList, timestamptz, updatedAt } from '@oxy.so/db';
import { APP_SCOPE_SOURCE } from '@peable.to/contracts/vocabulary';
import { creditNotes, invoiceLineItems } from './billingEngine';
import { prices } from './catalog';
import { checkoutSessionLineItems } from './checkout';
import { customers } from './customers';
import { disputes } from './disputes';
import { merchants } from './merchants';
import { refunds } from './refunds';
import {
  CREDIT_BALANCE_TRANSACTION_TYPES,
  CREDIT_GRANT_CATEGORIES,
  CREDIT_GRANT_PRIORITY,
  CREDIT_GRANT_SOURCE_TYPES,
  CREDIT_GRANT_VOID_SOURCE_TYPES,
  CREDIT_RESERVATION_STATUSES,
  RECURRING_INTERVALS,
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
 * remainder with it; `amount_voided` is what a refund or credit note of the
 * payment that created it took back (only ever from the unconsumed rest).
 * `source_type` says what created it, and a paid line's grant names that line
 * (`source_invoice_line_item_id` | `source_checkout_session_line_item_id`),
 * unique: a line grants once.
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
    /** The paid invoice line whose price granted it (`source_type = 'invoice_line_item'`). */
    sourceInvoiceLineItemId: text(),
    /** The paid checkout line whose price granted it (`source_type = 'checkout_session_line_item'`). */
    sourceCheckoutSessionLineItemId: text(),
    metadata: jsonb().$type<Record<string, string>>().notNull().default(emptyMetadata),
    voidedAt: timestamptz(),
    /** Units a refund or credit note took back from the unconsumed rest; `'0'` when none. */
    amountVoided: text().notNull().default('0'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('credit_grants_public_id_key').on(table.publicId),
    // By id alone, as the ledger's grant reference: the service takes the line
    // from the invoice or session it is granting for, of the same merchant.
    foreignKey({
      name: 'credit_grants_source_invoice_line_item_fkey',
      columns: [table.sourceInvoiceLineItemId],
      foreignColumns: [invoiceLineItems.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_grants_source_checkout_session_line_item_fkey',
      columns: [table.sourceCheckoutSessionLineItemId],
      foreignColumns: [checkoutSessionLineItems.id],
    }).onDelete('restrict'),
    // A paid line grants ONCE: a retried completion or a replayed payment
    // event meets this and grants nothing.
    uniqueIndex('credit_grants_source_invoice_line_item_key')
      .on(table.sourceInvoiceLineItemId)
      .where(sql`${table.sourceInvoiceLineItemId} is not null`),
    uniqueIndex('credit_grants_source_checkout_session_line_item_key')
      .on(table.sourceCheckoutSessionLineItemId)
      .where(sql`${table.sourceCheckoutSessionLineItemId} is not null`),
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
    // Each source type names exactly its own reference.
    check(
      'credit_grants_source_check',
      sql.raw(
        `(source_type = 'invoice_line_item') = (source_invoice_line_item_id is not null) and (source_type = 'checkout_session_line_item') = (source_checkout_session_line_item_id is not null)`,
      ),
    ),
    // '0' or positive, one spelling, never more than the grant.
    check(
      'credit_grants_amount_voided_check',
      sql.raw(
        `(amount_voided = '0' or amount_voided ~ '^[1-9][0-9]*$') and amount_voided::numeric <= amount::numeric`,
      ),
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
 * What ONE paid-back source voided of ONE paid grant (ADR 0027 D6): a refund
 * of the payment, a credit note on the grant's invoice line, or a lost dispute
 * of the payment. `amount` is how much of the grant's `amount_voided` this
 * source took (only ever from the unconsumed rest, so it can be `'0'`), and
 * `voids_grant` says this source's share completed the grant and set its
 * `voided_at`. When the money did not go back after all (the refund failed,
 * the note was voided, the dispute was won) the row is RESTORED
 * (`restored_at`): its `amount` leaves the grant's `amount_voided`, and a
 * restored source never voids that grant again. One row per (grant, source),
 * by a unique index; written only under the grant's row lock by
 * `paidCredits.ts`. The grant's `amount_voided` is the sum of its unrestored
 * rows (plus what was voided before this table existed). Internal: not on the
 * wire, and not the reservation ledger (`credit_balance_transactions`).
 */
export const creditGrantVoids = pgTable(
  'credit_grant_voids',
  {
    id: generatedId(),
    creditGrantId: text().notNull(),
    sourceType: text().notNull(),
    refundId: text(),
    creditNoteId: text(),
    disputeId: text(),
    amount: text().notNull(),
    voidsGrant: boolean().notNull().default(false),
    restoredAt: timestamptz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    foreignKey({
      name: 'credit_grant_voids_credit_grant_fkey',
      columns: [table.creditGrantId],
      foreignColumns: [creditGrants.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_grant_voids_refund_fkey',
      columns: [table.refundId],
      foreignColumns: [refunds.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_grant_voids_credit_note_fkey',
      columns: [table.creditNoteId],
      foreignColumns: [creditNotes.id],
    }).onDelete('restrict'),
    foreignKey({
      name: 'credit_grant_voids_dispute_fkey',
      columns: [table.disputeId],
      foreignColumns: [disputes.id],
    }).onDelete('restrict'),
    // One row per (grant, source); also the read of a grant's rows (its prefix).
    unique('credit_grant_voids_grant_source_key')
      .on(table.creditGrantId, table.refundId, table.creditNoteId, table.disputeId)
      .nullsNotDistinct(),
    check(
      'credit_grant_voids_source_type_check',
      sql.raw(`source_type in (${inList(CREDIT_GRANT_VOID_SOURCE_TYPES)})`),
    ),
    // Each source type names exactly its own reference.
    check(
      'credit_grant_voids_source_check',
      sql.raw(
        `(source_type = 'refund') = (refund_id is not null) and (source_type = 'credit_note') = (credit_note_id is not null) and (source_type = 'dispute') = (dispute_id is not null)`,
      ),
    ),
    // '0' or positive, one spelling (not the money pattern: credits are not money).
    check('credit_grant_voids_amount_check', sql.raw(`amount = '0' or amount ~ '^[1-9][0-9]*$'`)),
  ],
);

/**
 * A price's `credit_grant` (ADR 0027 D6, Peable extension): what one unit of it
 * grants its buyer when paid. One row per price, written only by
 * `insertPrice` in the transaction that creates the price and never updated —
 * like the price's amount. A row rather than columns on `prices`, so the
 * credit type is a composite same-merchant reference and the shape CHECKs
 * live beside it; the rules a CHECK cannot see (not metered, not tiered) are
 * the contract validator's.
 */
export const priceCreditGrants = pgTable(
  'price_credit_grants',
  {
    priceId: text().notNull(),
    merchantId: text().notNull(),
    creditTypeId: text().notNull(),
    /** Units per unit sold. */
    amount: text().notNull(),
    category: text().notNull(),
    /** How long the granted credits last; both null: see `paidCredits.ts`. */
    expiresAfterInterval: text(),
    expiresAfterIntervalCount: integer(),
    priority: integer().notNull().default(CREDIT_GRANT_PRIORITY.default),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ name: 'price_credit_grants_pkey', columns: [table.priceId] }),
    foreignKey({
      name: 'price_credit_grants_price_fkey',
      columns: [table.priceId, table.merchantId],
      foreignColumns: [prices.id, prices.merchantId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'price_credit_grants_credit_type_fkey',
      columns: [table.creditTypeId, table.merchantId],
      foreignColumns: [creditTypes.id, creditTypes.merchantId],
    }).onDelete('restrict'),
    check('price_credit_grants_amount_check', sql.raw(`amount ~ '^[1-9][0-9]*$'`)),
    check(
      'price_credit_grants_category_check',
      sql.raw(`category in (${inList(CREDIT_GRANT_CATEGORIES)})`),
    ),
    check(
      'price_credit_grants_expires_after_check',
      sql.raw(
        `(expires_after_interval is null) = (expires_after_interval_count is null) and (expires_after_interval is null or expires_after_interval in (${inList(RECURRING_INTERVALS)})) and (expires_after_interval_count is null or expires_after_interval_count between 1 and case expires_after_interval when 'day' then 1095 when 'week' then 156 when 'month' then 36 else 3 end)`,
      ),
    ),
    check(
      'price_credit_grants_priority_check',
      sql.raw(`priority between ${CREDIT_GRANT_PRIORITY.min} and ${CREDIT_GRANT_PRIORITY.max}`),
    ),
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
