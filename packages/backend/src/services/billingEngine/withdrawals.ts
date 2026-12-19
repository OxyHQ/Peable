/**
 * The EU right of withdrawal (ADR 0027 D9), for every merchant's consumer
 * sales of digital content and services. Stripe has none; this is Peable's.
 *
 * - **A subscription** may be withdrawn from within 14 days of its first paid
 *   invoice (the later of that invoice's period start and its payment). ONE
 *   transaction cancels it now (no proration, no final invoice), issues the
 *   credit note against that invoice (its tax reversal with it, ADR 0013),
 *   reserves the refund of its payment and records the withdrawal, each with
 *   its event. The refund is pro rata for the time not yet served when the
 *   payer asked for immediate performance, the whole payment otherwise — the
 *   rule oxy's Mention Plus withdrawal applied, rounded once in the
 *   currency's base unit.
 * - **A one-time purchase** (a `payment`-mode Checkout Session) may be withdrawn
 *   from within 14 days of its completion unless the payer asked for
 *   immediate performance (delivered digital content has no withdrawal):
 *   the whole payment back and its tax reversed, in one transaction.
 *
 * The refund's `external_ref` is the withdrawal's `wdr_…`, and the row is
 * written in that transaction: the provider half runs after the commit
 * through `createRefund`, which finds the row and resumes it, so a repeated
 * withdraw answers the same withdrawal and can never move the money twice.
 * A provider that cannot be reached then leaves the refund `pending` and the
 * withdrawal answered: the refund retrier (`refunds/refundRetrier.ts`) sends
 * it on its backoff under the same provider key, so the withdrawal completes
 * by itself — and so does one whose task died between the commit and the
 * call, the row being written with its first retry scheduled.
 * Peable treats every sale as a consumer's (it cannot tell a business from a
 * consumer; tax compliance counts every sale as B2C for the same reason) — an
 * over-grant, never an under-grant. FairCoin is never held by Peable, so a
 * FairCoin payment is refused (`withdrawal_refund_unavailable`): its merchant
 * refunds from its own wallet and records it with a credit note.
 */
import type { Withdrawal } from '@peable.to/shared-types';
import { and, eq, isNull } from 'drizzle-orm';
import { setCreditNoteRefund } from '../../db/billingEngine/creditNoteRepository';
import { findInvoiceById, lockInvoice } from '../../db/billingEngine/invoiceRepository';
import {
  findSubscriptionForMerchant,
  lockSubscription,
  type SubscriptionRow,
} from '../../db/billingEngine/subscriptionRepository';
import {
  findConsentForSession,
  findConsentForSubscription,
  findFirstPaidSubscriptionInvoiceId,
  findWithdrawalForSession,
  findWithdrawalForSubscription,
  type ImmediatePerformanceConsentRow,
  insertWithdrawal,
  type WithdrawalRow,
} from '../../db/billingEngine/withdrawalRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { findSessionForMerchant, lockSession } from '../../db/payments/checkoutSessionRepository';
import { findIntentById, type PaymentIntentRow } from '../../db/payments/paymentIntentRepository';
import { getDb, type DatabaseOrTransaction, type Transaction } from '../../db/postgres';
import { sumCommittedRefunds } from '../../db/refunds/refundRepository';
import { taxTransactions } from '../../db/schema';
import { newId } from '../../lib/ids';
import { toUnix } from '../../lib/time';
import { createRefund, reserveRefundIn } from '../refunds/refundService';
import { reverseTaxTransaction } from '../tax/taxService';
import { kickWebhookOutbox } from '../webhookOutbox';
import { issueCreditNoteIn } from './creditNotes';
import { BillingEngineError, missing } from './errors';
import { engineNow } from './runtime';
import { subscriptionIsTerminal } from './stateMachines';
import { cancelSubscriptionIn } from './subscriptions';

/** The EU's 14 days (Directive 2011/83/EU art. 9). */
export const WITHDRAWAL_WINDOW_MS = 14 * 86_400_000;

/**
 * What goes back for a paid period `[start, end)` withdrawn at `at`: the
 * payment less the time served, rounded half up ONCE in base units — oxy's
 * `proratedWithdrawalRefund`, in `bigint`.
 */
export function proratedWithdrawalRefund(paid: bigint, start: Date, end: Date, at: Date): bigint {
  const full = BigInt(end.getTime() - start.getTime());
  if (full <= 0n) throw new Error('a paid period has a positive length');
  let elapsed = BigInt(at.getTime() - start.getTime());
  if (elapsed < 0n) elapsed = 0n;
  if (elapsed > full) elapsed = full;
  const charge = (paid * 2n * elapsed + full) / (2n * full);
  return paid - charge;
}

/**
 * Charging for the time served is allowed only against the payer's express
 * request to start at once; without it, the whole payment comes back.
 */
export function withdrawalRefund(
  paid: bigint,
  consent: ImmediatePerformanceConsentRow | null,
  start: Date,
  end: Date,
  at: Date,
): bigint {
  return consent ? proratedWithdrawalRefund(paid, start, end, at) : paid;
}

export function toWithdrawalDTO(row: WithdrawalRow): Withdrawal {
  return {
    id: row.publicId,
    object: 'withdrawal',
    livemode: row.livemode,
    subscription: row.subscriptionPublicId,
    checkout_session: row.checkoutSessionPublicId,
    payment_intent: row.paymentIntentPublicId,
    invoice: row.invoicePublicId,
    credit_note: row.creditNotePublicId,
    refund: row.refundPublicId,
    amount: row.amount,
    currency: row.currency,
    immediate_performance:
      row.termsVersion !== null && row.acceptedAt !== null
        ? { terms_version: row.termsVersion, accepted_at: toUnix(row.acceptedAt) }
        : null,
    created: toUnix(row.requestedAt),
  };
}

function windowClosed(what: string): BillingEngineError {
  return new BillingEngineError(
    'withdrawal_window_closed',
    `the 14-day right of withdrawal from this ${what} has lapsed`,
    undefined,
    409,
  );
}

function refundUnavailable(): BillingEngineError {
  return new BillingEngineError(
    'withdrawal_refund_unavailable',
    'this payment was not made by card through Peable (FairCoin is refunded by the merchant from its own wallet); cancel and issue a credit note instead',
    undefined,
    409,
  );
}

/** The refundable card payment a withdrawal gives back, or the refusal. */
async function cardPayment(
  tx: DatabaseOrTransaction,
  paymentIntentId: string | null,
): Promise<PaymentIntentRow> {
  const intent = paymentIntentId ? await findIntentById(tx, paymentIntentId) : null;
  if (intent?.rail !== 'card' || intent.status !== 'succeeded') throw refundUnavailable();
  return intent;
}

/** What the rule owes less what already went back (or is on its way) on this payment. */
async function stillOwed(
  tx: DatabaseOrTransaction,
  intent: PaymentIntentRow,
  owed: bigint,
): Promise<bigint> {
  const already = BigInt(await sumCommittedRefunds(tx, intent.id));
  return owed > already ? owed - already : 0n;
}

/**
 * The provider half of the reserved refund, after the commit. A refund that
 * already reached the provider is answered as it is, so a repeated withdraw
 * is cheap and moves nothing twice; one the provider could not be reached
 * for stays `pending` for the retrier and does not fail the withdrawal.
 */
async function finishRefund(row: WithdrawalRow): Promise<WithdrawalRow> {
  if (row.refundId === null) return row;
  const intent = await findIntentById(getDb(), row.paymentIntentId);
  if (!intent) throw new Error(`withdrawal ${row.publicId} lost its payment`);
  await createRefund({
    merchantId: row.merchantId,
    intent,
    externalRef: row.publicId,
    amount: row.amount,
    reason: 'requested_by_customer',
  });
  return row;
}

/** `POST /v1/subscriptions/:id/withdraw` (and the portal's Withdraw). */
export async function withdrawSubscription(
  merchant: MerchantRow,
  publicId: string,
): Promise<WithdrawalRow> {
  const db = getDb();
  const found = await findSubscriptionForMerchant(db, publicId, merchant.id);
  if (!found) throw missing('subscription');
  const existing = await findWithdrawalForSubscription(db, found.id);
  if (existing) return finishRefund(existing);
  const row = await db.transaction(async (tx) => {
    const subscription = await lockSubscription(tx, found.id);
    if (!subscription) throw missing('subscription');
    const again = await findWithdrawalForSubscription(tx, subscription.id);
    if (again) return again;
    if (subscriptionIsTerminal(subscription.status)) {
      throw new BillingEngineError(
        'subscription_unexpected_state',
        `this subscription is already ${subscription.status}`,
        undefined,
        409,
      );
    }
    const invoiceId = await findFirstPaidSubscriptionInvoiceId(tx, subscription.id);
    const invoice = invoiceId ? await lockInvoice(tx, invoiceId) : null;
    if (!invoice?.paidAt) {
      throw new BillingEngineError(
        'subscription_unexpected_state',
        'nothing has been paid on this subscription yet; cancel it instead',
        undefined,
        409,
      );
    }
    const now = await engineNow(tx, subscription.testClockId);
    const start = new Date(Math.max(invoice.periodStart.getTime(), invoice.paidAt.getTime()));
    if (now.getTime() >= start.getTime() + WITHDRAWAL_WINDOW_MS) throw windowClosed('subscription');
    const intent = await cardPayment(tx, invoice.paymentIntentId);
    const consent = await findConsentForSubscription(tx, subscription.id);
    const owed = withdrawalRefund(
      BigInt(invoice.amountPaid),
      consent,
      start,
      invoice.periodEnd,
      now,
    );
    const amount = await stillOwed(tx, intent, owed);
    const withdrawalId = newId('wdr');

    await cancelSubscriptionIn(tx, subscription, now);
    let creditNoteId: string | null = null;
    let refundId: string | null = null;
    if (amount > 0n) {
      const note = await issueCreditNoteIn(tx, merchant, invoice, {
        invoice: invoice.publicId,
        amount: amount.toString(),
        refundAmount: amount.toString(),
        memo: 'Withdrawal within 14 days',
        metadata: { withdrawal: withdrawalId },
      });
      const refund = await reserveRefundIn(tx, {
        merchantId: merchant.id,
        intent,
        externalRef: withdrawalId,
        amount: amount.toString(),
        reason: 'requested_by_customer',
        metadata: { withdrawal: withdrawalId },
      });
      await setCreditNoteRefund(tx, note.id, refund.id);
      creditNoteId = note.id;
      refundId = refund.id;
    }
    return insertWithdrawal(tx, {
      publicId: withdrawalId,
      merchantId: merchant.id,
      subscriptionId: subscription.id,
      checkoutSessionId: null,
      paymentIntentId: intent.id,
      invoiceId: invoice.id,
      creditNoteId,
      refundId,
      amount: amount.toString(),
      currency: intent.currency,
      consent,
      requestedAt: now,
    });
  });
  kickWebhookOutbox();
  return finishRefund(row);
}

/** The session's committed tax transaction (the original, not a reversal), if any. */
async function sessionTaxTransaction(
  tx: Transaction,
  merchantId: string,
  sessionPublicId: string,
): Promise<string | null> {
  const [row] = await tx
    .select({ id: taxTransactions.id })
    .from(taxTransactions)
    .where(
      and(
        eq(taxTransactions.merchantId, merchantId),
        eq(taxTransactions.reference, sessionPublicId),
        isNull(taxTransactions.reversalOfId),
      ),
    );
  return row?.id ?? null;
}

/** `POST /v1/checkout_sessions/:id/withdraw`: a one-time purchase. */
export async function withdrawCheckoutSession(
  merchant: MerchantRow,
  publicId: string,
): Promise<WithdrawalRow> {
  const db = getDb();
  const found = await findSessionForMerchant(db, publicId, merchant.id);
  if (!found) throw missing('checkout session');
  const existing = await findWithdrawalForSession(db, found.id);
  if (existing) return finishRefund(existing);
  const row = await db.transaction(async (tx) => {
    const session = await lockSession(tx, found.id);
    if (!session) throw missing('checkout session');
    const again = await findWithdrawalForSession(tx, session.id);
    if (again) return again;
    if (session.mode !== 'payment') {
      throw new BillingEngineError(
        'parameter_invalid',
        session.mode === 'subscription'
          ? 'a subscription is withdrawn from with POST /v1/subscriptions/:id/withdraw'
          : 'a setup session sold nothing',
      );
    }
    if (session.status !== 'complete' || session.paymentStatus !== 'paid' || !session.completedAt) {
      throw new BillingEngineError(
        'payment_intent_unexpected_state',
        'nothing has been paid on this checkout session',
        undefined,
        409,
      );
    }
    if (await findConsentForSession(tx, session.id)) {
      throw new BillingEngineError(
        'withdrawal_waived',
        'the payer asked for immediate performance and acknowledged losing the right of withdrawal',
        undefined,
        409,
      );
    }
    const now = new Date();
    if (now.getTime() >= session.completedAt.getTime() + WITHDRAWAL_WINDOW_MS) {
      throw windowClosed('purchase');
    }
    const intent = await cardPayment(tx, session.paymentIntentId);
    const amount = await stillOwed(tx, intent, BigInt(intent.amountReceived));
    const withdrawalId = newId('wdr');
    const tax = await sessionTaxTransaction(tx, merchant.id, session.publicId);
    if (tax) {
      await reverseTaxTransaction(tx, {
        originalId: tax,
        reference: withdrawalId,
        reversedAt: now,
        target: (_reversed, total) => total,
      });
    }
    const refund =
      amount > 0n
        ? await reserveRefundIn(tx, {
            merchantId: merchant.id,
            intent,
            externalRef: withdrawalId,
            amount: amount.toString(),
            reason: 'requested_by_customer',
            metadata: { withdrawal: withdrawalId },
          })
        : null;
    return insertWithdrawal(tx, {
      publicId: withdrawalId,
      merchantId: merchant.id,
      subscriptionId: null,
      checkoutSessionId: session.id,
      paymentIntentId: intent.id,
      invoiceId: null,
      creditNoteId: null,
      refundId: refund?.id ?? null,
      amount: amount.toString(),
      currency: intent.currency,
      consent: null,
      requestedAt: now,
    });
  });
  kickWebhookOutbox();
  return finishRefund(row);
}

/**
 * Until when the customer may still withdraw from `subscriptionId`, for the
 * portal: the window's end while it is open on a card payment and the
 * subscription is live, else `null`.
 */
export async function withdrawableUntil(
  db: DatabaseOrTransaction,
  subscription: Pick<SubscriptionRow, 'id' | 'status' | 'testClockId'>,
  withdrawn: ReadonlySet<string>,
): Promise<Date | null> {
  if (withdrawn.has(subscription.id) || subscriptionIsTerminal(subscription.status)) return null;
  const invoiceId = await findFirstPaidSubscriptionInvoiceId(db, subscription.id);
  if (!invoiceId) return null;
  const invoice = await findInvoiceById(db, invoiceId);
  if (!invoice?.paidAt || !invoice.paymentIntentId) return null;
  const intent = await findIntentById(db, invoice.paymentIntentId);
  if (intent?.rail !== 'card') return null;
  const start = Math.max(invoice.periodStart.getTime(), invoice.paidAt.getTime());
  const until = new Date(start + WITHDRAWAL_WINDOW_MS);
  const now = await engineNow(db, subscription.testClockId);
  return now < until ? until : null;
}
