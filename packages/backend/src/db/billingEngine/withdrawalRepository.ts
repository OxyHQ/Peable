import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type { CurrencyCode } from '@peable.to/shared-types';
import { immediatePerformanceConsents, invoices, withdrawals } from '../schema';
import type { DatabaseOrTransaction } from '../postgres';
import { merchantLivemodeOf } from '../merchants/merchantLivemode';
import { publicIdOf, requiredPublicIdOf } from './columns';

/**
 * The EU right of withdrawal's two tables (ADR 0027 D9): the payer's
 * immediate-performance request copied from its session, and the withdrawals.
 */

export interface ImmediatePerformanceConsentRow {
  readonly termsVersion: string;
  readonly acceptedAt: Date;
}

/**
 * Copy a session's immediate-performance request onto the payment it created
 * (and, `subscription` mode, its subscription). One per session: a repeat,
 * as a re-recorded completion is, writes nothing.
 */
export async function copyImmediatePerformanceConsent(
  db: DatabaseOrTransaction,
  params: {
    merchantId: string;
    checkoutSessionId: string;
    paymentIntentId: string;
    termsVersion: string;
    acceptedAt: Date;
  },
): Promise<void> {
  await db
    .insert(immediatePerformanceConsents)
    .values({ id: uuidv7(), ...params })
    .onConflictDoNothing();
}

/** `subscription` mode: name the subscription the session's consent covers. */
export async function attachConsentToSubscription(
  db: DatabaseOrTransaction,
  checkoutSessionId: string,
  subscriptionId: string,
): Promise<void> {
  await db
    .update(immediatePerformanceConsents)
    .set({ subscriptionId })
    .where(eq(immediatePerformanceConsents.checkoutSessionId, checkoutSessionId));
}

const CONSENT_COLUMNS = {
  termsVersion: immediatePerformanceConsents.termsVersion,
  acceptedAt: immediatePerformanceConsents.acceptedAt,
};

export async function findConsentForSubscription(
  db: DatabaseOrTransaction,
  subscriptionId: string,
): Promise<ImmediatePerformanceConsentRow | null> {
  const [row] = await db
    .select(CONSENT_COLUMNS)
    .from(immediatePerformanceConsents)
    .where(eq(immediatePerformanceConsents.subscriptionId, subscriptionId));
  return row ?? null;
}

export async function findConsentForSession(
  db: DatabaseOrTransaction,
  checkoutSessionId: string,
): Promise<ImmediatePerformanceConsentRow | null> {
  const [row] = await db
    .select(CONSENT_COLUMNS)
    .from(immediatePerformanceConsents)
    .where(eq(immediatePerformanceConsents.checkoutSessionId, checkoutSessionId));
  return row ?? null;
}

export interface WithdrawalRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly subscriptionId: string | null;
  readonly subscriptionPublicId: string | null;
  readonly checkoutSessionId: string | null;
  readonly checkoutSessionPublicId: string | null;
  readonly paymentIntentId: string;
  readonly paymentIntentPublicId: string;
  readonly invoicePublicId: string | null;
  readonly creditNotePublicId: string | null;
  readonly refundId: string | null;
  readonly refundPublicId: string | null;
  readonly amount: string;
  readonly currency: CurrencyCode;
  readonly termsVersion: string | null;
  readonly acceptedAt: Date | null;
  readonly requestedAt: Date;
}

const W = 'withdrawals';
const COLUMNS = {
  id: withdrawals.id,
  publicId: withdrawals.publicId,
  merchantId: withdrawals.merchantId,
  livemode: merchantLivemodeOf(withdrawals.merchantId),
  subscriptionId: withdrawals.subscriptionId,
  subscriptionPublicId: publicIdOf('subscriptions', W, 'subscription_id'),
  checkoutSessionId: withdrawals.checkoutSessionId,
  checkoutSessionPublicId: publicIdOf('checkout_sessions', W, 'checkout_session_id'),
  paymentIntentId: withdrawals.paymentIntentId,
  paymentIntentPublicId: requiredPublicIdOf('payment_intents', W, 'payment_intent_id'),
  invoicePublicId: publicIdOf('invoices', W, 'invoice_id'),
  creditNotePublicId: publicIdOf('credit_notes', W, 'credit_note_id'),
  refundId: withdrawals.refundId,
  refundPublicId: publicIdOf('refunds', W, 'refund_id'),
  amount: withdrawals.amount,
  currency: sql<CurrencyCode>`${withdrawals.currency}`,
  termsVersion: withdrawals.termsVersion,
  acceptedAt: withdrawals.acceptedAt,
  requestedAt: withdrawals.requestedAt,
};

export interface InsertWithdrawalParams {
  readonly publicId: string;
  readonly merchantId: string;
  readonly subscriptionId: string | null;
  readonly checkoutSessionId: string | null;
  readonly paymentIntentId: string;
  readonly invoiceId: string | null;
  readonly creditNoteId: string | null;
  readonly refundId: string | null;
  readonly amount: string;
  readonly currency: CurrencyCode;
  readonly consent: ImmediatePerformanceConsentRow | null;
  readonly requestedAt: Date;
}

export async function insertWithdrawal(
  db: DatabaseOrTransaction,
  params: InsertWithdrawalParams,
): Promise<WithdrawalRow> {
  const { consent, ...rest } = params;
  const [row] = await db
    .insert(withdrawals)
    .values({
      id: uuidv7(),
      ...rest,
      termsVersion: consent?.termsVersion ?? null,
      acceptedAt: consent?.acceptedAt ?? null,
    })
    .returning(COLUMNS);
  if (!row) throw new Error('withdrawal insert returned nothing');
  return row;
}

export async function findWithdrawalForSubscription(
  db: DatabaseOrTransaction,
  subscriptionId: string,
): Promise<WithdrawalRow | null> {
  const [row] = await db
    .select(COLUMNS)
    .from(withdrawals)
    .where(eq(withdrawals.subscriptionId, subscriptionId));
  return row ?? null;
}

export async function findWithdrawalForSession(
  db: DatabaseOrTransaction,
  checkoutSessionId: string,
): Promise<WithdrawalRow | null> {
  const [row] = await db
    .select(COLUMNS)
    .from(withdrawals)
    .where(eq(withdrawals.checkoutSessionId, checkoutSessionId));
  return row ?? null;
}

/** Which of these subscriptions were already withdrawn from. */
export async function withdrawnSubscriptionIds(
  db: DatabaseOrTransaction,
  subscriptionIds: readonly string[],
): Promise<Set<string>> {
  if (subscriptionIds.length === 0) return new Set();
  const rows = await db
    .select({ id: withdrawals.subscriptionId })
    .from(withdrawals)
    .where(inArray(withdrawals.subscriptionId, [...subscriptionIds]));
  return new Set(rows.flatMap((row) => (row.id ? [row.id] : [])));
}

/**
 * A subscription's first PAID period invoice: what a withdrawal credits and
 * whose payment starts the 14 days (ADR 0027 D9). A trial's zero invoice is
 * not one; the first charged one after it is.
 */
export async function findFirstPaidSubscriptionInvoiceId(
  db: DatabaseOrTransaction,
  subscriptionId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: invoices.id })
    .from(invoices)
    .where(
      and(
        eq(invoices.subscriptionId, subscriptionId),
        eq(invoices.status, 'paid'),
        inArray(invoices.billingReason, ['subscription_create', 'subscription_cycle']),
        sql`${invoices.amountPaid}::numeric > 0`,
      ),
    )
    .orderBy(asc(invoices.paidAt), asc(invoices.id))
    .limit(1);
  return row?.id ?? null;
}
