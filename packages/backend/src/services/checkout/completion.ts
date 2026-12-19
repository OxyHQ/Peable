/**
 * A Checkout Session follows its payment (Orbit Phase 3).
 *
 * Completion is never a client's word: it happens HERE, in the transaction
 * that moved the session's PaymentIntent (or SetupIntent), called from the one
 * place every intent transition records its events (`recordIntentEvent`) —
 * so the payment's status, the session's, its events, its redemption and its
 * receipt commit together or not at all (ADR 0001 D7).
 *
 * | Payment                                   | Session                                            |
 * |-------------------------------------------|----------------------------------------------------|
 * | `succeeded`                               | `complete`, `paid` — or, already complete unpaid, `paid` + `async_payment_succeeded` |
 * | `requires_capture` (manual capture)       | `complete`, `unpaid`                               |
 * | FairCoin `processing` (broadcast, confirming) | `complete`, `unpaid`; the chain decides later  |
 * | `canceled`                                | open → `expired` (a quoted FairCoin payment, or one canceled `recipient_key_changed`: open, unlinked); complete-unpaid FairCoin → `async_payment_failed` |
 *
 * On completion: the discount's redemption is counted (one guarded statement
 * each, `redeemCoupon` / `redeemPromotionCode`), a payment link's completed
 * sessions counted (deactivating it at its limit), a customer created when
 * `customer_creation: always`, and the checkout confirmation email queued.
 * When the session becomes PAID, its Peable Tax calculation becomes a committed
 * tax transaction, and a payment-mode session grants the credits its prices
 * carry (`paidCredits.ts`, ADR 0027 D6; a session that sells credits creates
 * its customer as `customer_creation: always` would).
 */
import type { CheckoutLocale } from '@peable.to/shared-types';
import { copyImmediatePerformanceConsent } from '../../db/billingEngine/withdrawalRepository';
import { grantEntitlementsForCheckoutSession } from '../billingEngine/entitlements';
import { redeemCoupon } from '../../db/catalog/couponRepository';
import { redeemPromotionCode } from '../../db/catalog/promotionCodeRepository';
import { claimCustomerCurrency } from '../../db/billingEngine/balanceRepository';
import { insertCustomer } from '../../db/customers/customerRepository';
import type { SetupIntentRow } from '../../db/customers/setupIntentRepository';
import {
  type CheckoutSessionRow,
  completeSession,
  expireSessionRow,
  findSessionByIntentId,
  findSessionBySetupIntentId,
  lockSession,
  markSessionPaid,
  setSessionCustomer,
  unlinkSessionPayment,
} from '../../db/payments/checkoutSessionRepository';
import type { PaymentIntentRow } from '../../db/payments/paymentIntentRepository';
import { countLinkCompletion } from '../../db/payments/paymentLinkRepository';
import { type DatabaseOrTransaction, getDb, type Transaction } from '../../db/postgres';
import type { DiscountRefusal } from '../catalog/pricing';
import { newId } from '../../lib/ids';
import { fromUnix } from '../../lib/time';
import { toCustomerDTO } from '../../lib/serialize';
import { toCheckoutSessionDTO } from '../../lib/serializeCheckout';
import { enqueueCheckoutConfirmation } from '../email/outbox';
import { recordEvent } from '../events';
import { commitTaxTransaction } from '../tax/taxService';
import { kickWebhookOutbox } from '../webhookOutbox';
import { recordLinkUpdated } from './linkService';
import { subscriptionCheckoutFulfiller } from './subscriptionFulfiller';
import { isRetiredReservation } from '../faircoin/retired';
import { grantCreditsForPaidSession, sessionSellsCredits } from '../billingEngine/paidCredits';

type CheckoutEventType =
  | 'checkout.session.completed'
  | 'checkout.session.expired'
  | 'checkout.session.async_payment_succeeded'
  | 'checkout.session.async_payment_failed';

async function recordSessionEvent(
  tx: DatabaseOrTransaction,
  row: CheckoutSessionRow,
  type: CheckoutEventType,
  previousAttributes?: Record<string, unknown>,
): Promise<void> {
  await recordEvent(tx, {
    merchantId: row.merchantId,
    type,
    object: toCheckoutSessionDTO(row),
    previousAttributes,
    account: row.connectedAccountPublicId,
    // Not `paymentIntentId`: a checkout event is the merchant's
    // (`WEBHOOK_EVENT_SCOPES`), even once the order has a payment.
  });
}

/**
 * Commit the session's Peable Tax calculation — it is a sale now. `rail` is the
 * PAYMENT's: a fiat order paid in FairCoin (ADR 0021) is a FairCoin sale.
 */
async function commitSessionTax(
  tx: DatabaseOrTransaction,
  row: CheckoutSessionRow,
  rail: CheckoutSessionRow['rail'],
): Promise<void> {
  if (row.taxCalculationId === null) return;
  await commitTaxTransaction(tx, {
    calculationPublicId: row.taxCalculationId,
    reference: row.publicId,
    rail,
    committedAt: new Date(),
    ...(row.paymentIntentPublicId && rail === 'card'
      ? { providerPaymentRef: row.paymentIntentPublicId }
      : {}),
  });
}

/**
 * The `preferred_locales` of a customer checkout creates: the language the
 * payer confirmed in, else the session's own, else none (a new customer has no
 * language of its own to keep).
 */
export function checkoutCustomerLocales(
  session: Pick<CheckoutSessionRow, 'payerLocale' | 'locale'>,
): CheckoutLocale[] {
  const locale = session.payerLocale ?? session.locale;
  return locale ? [locale] : [];
}

/** The session's customer, created from what the payer entered when it has none. */
async function withCustomer(
  tx: DatabaseOrTransaction,
  row: CheckoutSessionRow,
): Promise<CheckoutSessionRow> {
  if (row.customerId !== null) return row;
  const email = row.customerEmail ?? row.customerDetails?.email ?? null;
  const customer = await insertCustomer(tx, {
    publicId: newId('cus'),
    merchantId: row.merchantId,
    metadata: {},
    email,
    name: row.customerDetails?.name ?? null,
    phone: row.customerDetails?.phone ?? null,
    address: row.customerDetails?.address ?? null,
    preferredLocales: checkoutCustomerLocales(row),
  });
  await recordEvent(tx, {
    merchantId: row.merchantId,
    type: 'customer.created',
    object: toCustomerDTO(customer),
  });
  return (await setSessionCustomer(tx, row.id, customer.id)) ?? row;
}

/**
 * A session that sells credits needs a customer to grant them to (ADR 0027
 * D6): `if_required` makes one, as `always` does.
 */
async function withCustomerForCredits(
  tx: DatabaseOrTransaction,
  row: CheckoutSessionRow,
): Promise<CheckoutSessionRow> {
  if (row.customerId !== null || !(await sessionSellsCredits(tx, row))) return row;
  return withCustomer(tx, row);
}

/** Everything a completion carries, after `open → complete` was written. */
async function finalizeCompletion(
  tx: DatabaseOrTransaction,
  completed: CheckoutSessionRow,
  rail: CheckoutSessionRow['rail'] = completed.rail,
): Promise<CheckoutSessionRow> {
  let row = completed;
  if (row.couponId !== null && !(await redeemCoupon(tx, row.couponId))) {
    process.emitWarning(`checkout: coupon redemption for ${row.publicId} exceeded its bound`);
  }
  if (row.promotionCodeId !== null && !(await redeemPromotionCode(tx, row.promotionCodeId))) {
    process.emitWarning(
      `checkout: promotion code redemption for ${row.publicId} exceeded its bound`,
    );
  }
  if (row.paymentLinkId !== null) {
    const counted = await countLinkCompletion(tx, row.paymentLinkId);
    if (counted?.deactivated) await recordLinkUpdated(tx, counted.row, { active: true });
  }
  if (row.customerCreation === 'always') row = await withCustomer(tx, row);
  else row = await withCustomerForCredits(tx, row);
  // The payer's immediate-performance request goes with the payment (and,
  // through the fulfiller, the subscription) a later withdrawal reads it from
  // (ADR 0027 D9).
  const immediate = row.consent?.immediate_performance;
  if (immediate && row.paymentIntentId !== null) {
    await copyImmediatePerformanceConsent(tx, {
      merchantId: row.merchantId,
      checkoutSessionId: row.id,
      paymentIntentId: row.paymentIntentId,
      termsVersion: immediate.terms_version,
      acceptedAt: fromUnix(immediate.accepted_at),
    });
  }
  if (row.mode === 'subscription') {
    await subscriptionCheckoutFulfiller()?.complete(tx, row);
  }
  // ADR 0027 D10: a customer's first paid order fixes the currency they bill
  // in (a subscription's does it in the engine). A customer who already bills
  // in another currency keeps it: the order was priced and paid either way.
  if (row.mode === 'payment' && row.paymentStatus === 'paid' && row.customerId !== null) {
    await claimCustomerCurrency(tx, row.customerId, row.currency);
  }
  // ONE tax transaction per charge. A subscription session's charge IS its
  // first invoice's payment, and the engine commits that invoice's tax when
  // it is paid (`commitInvoiceTax`); the session's own calculation only showed
  // the order's tax, so committing it too counted the sale twice in the tax
  // report. A payment session's charge has no invoice: the session records it.
  if (row.paymentStatus === 'paid' && row.mode === 'payment') {
    await commitSessionTax(tx, row, rail);
    // The credits its prices grant, with the payment (ADR 0027 D6).
    await grantCreditsForPaidSession(tx, row);
  }
  // A paid one-time order grants its products' time-boxed features (ADR 0027 D5).
  await grantEntitlementsForCheckoutSession(tx, row);
  await recordSessionEvent(tx, row, 'checkout.session.completed', { status: 'open' });
  await enqueueCheckoutConfirmation(tx, row);
  return row;
}

/**
 * The session wrapping this payment follows where the payment now stands.
 * In the caller's transaction (the transition's). Idempotent: every write is a
 * compare-and-swap, so a re-recorded event changes nothing twice.
 */
export async function followIntentForCheckout(
  tx: DatabaseOrTransaction,
  intent: PaymentIntentRow,
): Promise<void> {
  const found = await findSessionByIntentId(tx, intent.id);
  if (!found) return;
  const session = await lockSession(tx, found.id);
  if (!session) return;

  switch (intent.status) {
    case 'succeeded': {
      if (session.status === 'open') {
        const completed = await completeSession(tx, session.id, 'paid');
        if (completed) await finalizeCompletion(tx, completed, intent.rail);
      } else if (session.status === 'complete' && session.paymentStatus === 'unpaid') {
        const paid = await markSessionPaid(tx, session.id);
        if (paid) {
          await commitSessionTax(tx, paid, intent.rail);
          // Completed before it sold credits needed a customer: one now.
          const owner = await withCustomerForCredits(tx, paid);
          await grantCreditsForPaidSession(tx, owner);
          await grantEntitlementsForCheckoutSession(tx, owner);
          if (intent.rail === 'faircoin') {
            await recordSessionEvent(tx, paid, 'checkout.session.async_payment_succeeded', {
              payment_status: 'unpaid',
            });
          }
        }
      }
      return;
    }
    case 'requires_capture': {
      if (session.status !== 'open') return;
      const completed = await completeSession(tx, session.id, 'unpaid');
      if (completed) await finalizeCompletion(tx, completed, intent.rail);
      return;
    }
    case 'processing': {
      // A card is processing for seconds and may still decline; a FairCoin
      // payment is broadcast — the payer has paid, the chain is confirming.
      if (intent.rail !== 'faircoin' || session.status !== 'open') return;
      const completed = await completeSession(tx, session.id, 'unpaid');
      if (completed) await finalizeCompletion(tx, completed, intent.rail);
      return;
    }
    case 'canceled': {
      // A QUOTED FairCoin payment ends on its quote's clock, not the order's
      // (ADR 0021 D3), and one retired because its recipient's key was
      // replaced or its network closed (ADR 0002, amended 2026-11-06) ends on
      // the key's or the gate's: either way the open order forgets it and
      // waits for a fresh reservation.
      if (
        session.status === 'open' &&
        (intent.faircoinQuote !== null || isRetiredReservation(intent.cancellationReason))
      ) {
        await unlinkSessionPayment(tx, session.id, intent.id);
        return;
      }
      if (session.status === 'open') {
        const expired = await expireSessionRow(tx, session.id);
        if (expired)
          await recordSessionEvent(tx, expired, 'checkout.session.expired', { status: 'open' });
      } else if (
        session.status === 'complete' &&
        session.paymentStatus === 'unpaid' &&
        intent.rail === 'faircoin'
      ) {
        await recordSessionEvent(tx, session, 'checkout.session.async_payment_failed');
      }
      return;
    }
    default:
      return;
  }
}

/** A setup session follows its SetupIntent, in the transaction that moved it. */
export async function followSetupIntentForCheckout(
  tx: DatabaseOrTransaction,
  setup: SetupIntentRow,
): Promise<void> {
  const found = await findSessionBySetupIntentId(tx, setup.id);
  if (!found) return;
  const session = await lockSession(tx, found.id);
  if (session?.status !== 'open') return;
  if (setup.status === 'succeeded') {
    const completed = await completeSession(tx, session.id, 'no_payment_required');
    if (completed) await finalizeCompletion(tx, completed);
  } else if (setup.status === 'canceled') {
    const expired = await expireSessionRow(tx, session.id);
    if (expired)
      await recordSessionEvent(tx, expired, 'checkout.session.expired', { status: 'open' });
  }
}

/**
 * A priced order a discount took to zero: nothing to pay, so it completes on
 * confirm (`no_payment_required`), its redemption reserved and counted under
 * the code's lock in one transaction.
 */
export async function completeZeroAmountSession(
  session: CheckoutSessionRow,
  reserve: (tx: Transaction, row: CheckoutSessionRow) => Promise<DiscountRefusal | null>,
): Promise<CheckoutSessionRow | 'refused'> {
  const outcome = await getDb().transaction(async (tx) => {
    const locked = await lockSession(tx, session.id);
    if (locked?.status !== 'open') return locked ?? session;
    if ((await reserve(tx, locked)) !== null) return 'refused' as const;
    const completed = await completeSession(tx, locked.id, 'no_payment_required');
    return completed ? finalizeCompletion(tx, completed) : locked;
  });
  kickWebhookOutbox();
  return outcome;
}
