import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, unique } from 'drizzle-orm/pg-core';
import { TERMS_VERSION_PATTERN } from '@peable.to/shared-types';
import { createdAt, generatedId, inList, timestamptz } from '@oxy.so/db';
import { creditNotes, invoices, subscriptions } from './billingEngine';
import { merchants } from './merchants';
import { checkoutSessions, paymentIntents } from './payments';
import { refunds } from './refunds';
import { BASE_UNIT_STRING_PATTERN, CURRENCY_CODES } from './valueSets';

/**
 * The EU right of withdrawal (ADR 0027 D9). See CONVENTIONS.md §Withdrawal.
 */

/**
 * A payer's immediate-performance request, copied at completion from the
 * session that recorded it (`checkout_sessions.consent`) onto the payment and
 * the subscription the session created, so a withdrawal reads it from the
 * object it withdraws from. One per session; never changed.
 */
export const immediatePerformanceConsents = pgTable(
  'immediate_performance_consents',
  {
    id: generatedId(),
    merchantId: text()
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    checkoutSessionId: text()
      .notNull()
      .references(() => checkoutSessions.id, { onDelete: 'restrict' }),
    paymentIntentId: text()
      .notNull()
      .references(() => paymentIntents.id, { onDelete: 'restrict' }),
    /** `subscription` mode: the subscription the session started. */
    subscriptionId: text(),
    termsVersion: text().notNull(),
    acceptedAt: timestamptz().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique('immediate_performance_consents_checkout_session_key').on(table.checkoutSessionId),
    unique('immediate_performance_consents_payment_intent_key').on(table.paymentIntentId),
    unique('immediate_performance_consents_subscription_key').on(table.subscriptionId),
    foreignKey({
      name: 'immediate_performance_consents_subscription_fkey',
      columns: [table.subscriptionId, table.merchantId],
      foreignColumns: [subscriptions.id, subscriptions.merchantId],
    }).onDelete('restrict'),
    check(
      'immediate_performance_consents_terms_version_check',
      sql.raw(`terms_version ~ '${TERMS_VERSION_PATTERN}'`),
    ),
  ],
);

/**
 * A withdrawal (`wdr_…`): one per subscription or one-time purchase, written
 * in the transaction that cancels, credits, reverses the tax and reserves the
 * refund, so a repeat finds it and only finishes the refund.
 */
export const withdrawals = pgTable(
  'withdrawals',
  {
    id: generatedId(),
    publicId: text().notNull(),
    merchantId: text()
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    subscriptionId: text(),
    checkoutSessionId: text().references(() => checkoutSessions.id, { onDelete: 'restrict' }),
    paymentIntentId: text()
      .notNull()
      .references(() => paymentIntents.id, { onDelete: 'restrict' }),
    invoiceId: text().references(() => invoices.id, { onDelete: 'restrict' }),
    creditNoteId: text().references(() => creditNotes.id, { onDelete: 'restrict' }),
    refundId: text().references(() => refunds.id, { onDelete: 'restrict' }),
    /** What is refunded, base units of `currency`. */
    amount: text().notNull(),
    currency: text().notNull(),
    /** The immediate-performance request the amount was computed with, if any. */
    termsVersion: text(),
    acceptedAt: timestamptz(),
    requestedAt: timestamptz().notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    unique('withdrawals_public_id_key').on(table.publicId),
    unique('withdrawals_subscription_key').on(table.subscriptionId),
    unique('withdrawals_checkout_session_key').on(table.checkoutSessionId),
    foreignKey({
      name: 'withdrawals_subscription_fkey',
      columns: [table.subscriptionId, table.merchantId],
      foreignColumns: [subscriptions.id, subscriptions.merchantId],
    }).onDelete('restrict'),
    index('withdrawals_merchant_id_id_idx').on(table.merchantId, table.id),
    /** A subscription's or a purchase's, never both; a subscription's credits its invoice. */
    check(
      'withdrawals_object_check',
      sql.raw(
        `(subscription_id is null) <> (checkout_session_id is null) and (subscription_id is null or invoice_id is not null) and (checkout_session_id is null or (invoice_id is null and credit_note_id is null))`,
      ),
    ),
    /** Money is owed exactly when a refund was reserved for it. */
    check(
      'withdrawals_amount_check',
      sql.raw(`amount ~ '${BASE_UNIT_STRING_PATTERN}' and (amount = '0') = (refund_id is null)`),
    ),
    check('withdrawals_currency_check', sql.raw(`currency in (${inList(CURRENCY_CODES)})`)),
    check(
      'withdrawals_immediate_performance_check',
      sql.raw(
        `(terms_version is null) = (accepted_at is null) and (terms_version is null or terms_version ~ '${TERMS_VERSION_PATTERN}')`,
      ),
    ),
  ],
);
