/**
 * Sending money back to a payer.
 *
 * The whole service turns on one arithmetic question — how much of this payment
 * has ALREADY gone back — and on getting it from the one place that knows: the
 * sum of succeeded refund rows. A stored total on the payment would be a second
 * home for the same fact, and the two disagree the first time a write is lost.
 */
import { closeReviewIn } from '../radar/reviewEvents';
import { endEntitlementGrantsPaidBy } from '../billingEngine/entitlements';
import { releaseReviewClose, REVIEW_REFUND_REF_PREFIX } from '../../db/radar/radarRepository';
import type { CurrencyCode, RefundReason } from '@peable.to/shared-types';
import {
  claimRefundAttempt,
  findRefundById,
  findRefundByPublicId,
  markRefundCanceled,
  findRefundByExternalRef,
  insertRefund,
  linkRefundObject,
  markRefundFailed,
  markRefundSucceeded,
  recordRefundAttemptFailure,
  releaseRefundLease,
  sumCommittedRefunds,
  type RefundRow,
} from '../../db/refunds/refundRepository';
import type { PaymentIntentRow } from '../../db/payments/paymentIntentRepository';
import { findChargeForIntent } from '../../db/payments/chargeRepository';
import { getDb, type DatabaseOrTransaction, type Transaction } from '../../db/postgres';
import { newId } from '../../lib/ids';
import { toChargeDTO, toRefundDTO } from '../../lib/serialize';
import { recordChargeEvent, recordRefundEvent } from '../intentTransition';
import { kickWebhookOutbox } from '../webhookOutbox';
import { selectStoredProvider } from '../providers/environmentGuard';
import {
  isMoneyMirroringProvider,
  isRefundLookupProvider,
  ProviderError,
  type PaymentProvider,
  type ProviderRefundResult,
} from '../providers/provider';
import { redactProviderMessage } from '../providers/redact';
import { followMoneyOnPayment } from '../billingEngine/paidCredits';

/** The payment cannot be refunded from where it stands. */
export class PaymentNotRefundableError extends Error {
  constructor(status: string) {
    super(`a refund needs a succeeded payment; this one is '${status}'`);
    this.name = 'PaymentNotRefundableError';
  }
}

/** More was asked for than the payment has left. */
export class RefundExceedsRemainingError extends Error {
  constructor(requested: string, remaining: string) {
    super(`a refund of ${requested} exceeds the ${remaining} still refundable on this payment`);
    this.name = 'RefundExceedsRemainingError';
  }
}

/** The rail cannot refund — true of the chain rail, whose money it never held. */
export class RefundsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefundsUnavailableError';
  }
}

// ---- Retrying a refund the provider could not be reached for ----------------

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** How long a refund keeps being retried after its first transient failure. */
export const REFUND_RETRY_WINDOW_MS = 3 * 24 * HOUR_MS;

/**
 * The wait after the n-th TRANSIENT failure (index n − 1): 1 min, 5 min,
 * 30 min, 2 h, 6 h, then every 12 h while the total stays within three days —
 * eleven attempts, the last about 68.6 hours after the first. Constants, not
 * configuration (no environment variable tunes money movement). Past the last
 * one the refund stays `pending` with nothing scheduled and the operator alert
 * says so; the merchant repeating its `external_ref` (or the withdrawal being
 * asked again) sends it once more.
 */
export const REFUND_RETRY_DELAYS_MS: readonly number[] = (() => {
  const delays = [MINUTE_MS, 5 * MINUTE_MS, 30 * MINUTE_MS, 2 * HOUR_MS, 6 * HOUR_MS];
  let total = delays.reduce((sum, delay) => sum + delay, 0);
  while (total + 12 * HOUR_MS <= REFUND_RETRY_WINDOW_MS) {
    delays.push(12 * HOUR_MS);
    total += 12 * HOUR_MS;
  }
  return delays;
})();

/** Transient failures after which an operator is alerted (and the merchant told). */
export const REFUND_RETRY_ALERT_AFTER = 5;

/**
 * The `failure_code` a still-`pending` refund carries once the provider has
 * been unreachable for {@link REFUND_RETRY_ALERT_AFTER} attempts — the retry
 * state on the wire without a new field (Stripe's Refund has none). Cleared
 * when the provider answers.
 */
export const REFUND_PROVIDER_UNAVAILABLE = 'provider_unavailable';

/**
 * The stable marker of the operator alert's log line, which a CloudWatch
 * metric filter on the ECS log group counts. Renaming it silences the alarm.
 */
export const REFUND_RETRY_ALERT_MARKER = 'peable_refund_retry_alert';

/** The claim of the one task sending a refund: longer than a provider call with its own retries. */
export const REFUND_ATTEMPT_LEASE_SECONDS = 300;

/** When the attempt after the `failedAttempts`-th transient failure falls due; `null` when spent. */
export function nextRefundAttemptAt(failedAttempts: number, now: Date): Date | null {
  const delay = REFUND_RETRY_DELAYS_MS[failedAttempts - 1];
  return delay === undefined ? null : new Date(now.getTime() + delay);
}

/** The first retry, written with the row: the safety net under the call that follows it. */
function safetyNet(now: Date): Date {
  return new Date(now.getTime() + (REFUND_RETRY_DELAYS_MS[0] ?? MINUTE_MS));
}

export interface CreateRefundInput {
  readonly merchantId: string;
  readonly intent: PaymentIntentRow;
  /** The MERCHANT's own id for this refund. The idempotency. */
  readonly externalRef: string;
  readonly amount: string;
  readonly reason?: RefundReason;
  readonly metadata?: Record<string, string>;
  /** Destination charges (ADR 0015 §3): refund Orbit's fee and pull the funds back, in proportion. */
  readonly refundApplicationFee?: boolean;
  readonly reverseTransfer?: boolean;
}

export interface CreateRefundResult {
  readonly refund: RefundRow;
  /** `false` when this refund had already been made. */
  readonly created: boolean;
}

/**
 * How much of a payment can still go back.
 *
 * Counts PENDING refunds as well as succeeded ones, and that is the budget
 * rather than the history. A refund sitting `pending` at the provider will most
 * likely land; two concurrent refunds that each read only the succeeded total
 * would both pass a check only one of them should, and the payer would be sent
 * more than they paid — which nothing reverses automatically and which they
 * have no reason to report. A `failed` refund moved nothing and is excluded, so
 * a refusal never becomes permanent.
 *
 * The payment's `amount_refunded` is still `sumSucceededRefunds` — money that
 * actually moved. The two questions are different and both get asked. The
 * budget is what was RECEIVED: a partial capture refunds no more than it took.
 *
 * `BigInt`, not `Number`: these are unbounded canonical integer strings, and a
 * float comparison starts rounding above `Number.MAX_SAFE_INTEGER` — which is
 * reachable in a minor-unit currency and is exactly where letting one unit
 * through matters most.
 */
export async function remainingRefundable(intent: PaymentIntentRow): Promise<string> {
  const committed = await sumCommittedRefunds(getDb(), intent.id);
  const remaining = BigInt(intent.amountReceived) - BigInt(committed);
  return (remaining > 0n ? remaining : 0n).toString();
}

function requireRefundProvider(intent: PaymentIntentRow): PaymentProvider {
  if (!intent.provider || !intent.providerObjectId) {
    // A settled payment with no provider object is a FairCoin payment. This
    // gateway never held those funds, so it has nothing to send back — not a
    // gap, a different rail.
    throw new RefundsUnavailableError(
      'this payment did not settle through a provider this gateway can refund from',
    );
  }
  // The payment's own mode (ADR 0017): a refund goes back through the key that
  // took the money, never a process-wide default.
  const provider = selectStoredProvider(
    intent.provider,
    intent.livemode,
    intent.chargeProviderAccountId,
  );
  if (!provider) {
    throw new RefundsUnavailableError(
      `the ${intent.provider} rail is not configured for ${intent.livemode ? 'live' : 'test'} mode on this deployment`,
    );
  }
  return provider;
}

/**
 * The row half of {@link createRefund}, in the caller's transaction: checks
 * the payment and its remaining budget, writes the `pending` row and its
 * `refund.created` event, and moves no money. The caller commits, then calls
 * `createRefund` with the same `externalRef`, which finds this row and makes
 * the provider half — the same resume an interrupted refund takes. Used where
 * the refund must commit with what it refunds (a withdrawal, ADR 0027 D9).
 */
export async function reserveRefundIn(
  tx: Transaction,
  input: Omit<CreateRefundInput, 'refundApplicationFee' | 'reverseTransfer'>,
): Promise<RefundRow> {
  const { intent } = input;
  if (intent.status !== 'succeeded') throw new PaymentNotRefundableError(intent.status);
  const provider = requireRefundProvider(intent);
  const committed = await sumCommittedRefunds(tx, intent.id);
  const remaining = BigInt(intent.amountReceived) - BigInt(committed);
  if (BigInt(input.amount) > remaining) {
    throw new RefundExceedsRemainingError(
      input.amount,
      (remaining > 0n ? remaining : 0n).toString(),
    );
  }
  const row = await insertRefund(tx, {
    publicId: newId('re'),
    merchantId: input.merchantId,
    paymentIntentId: intent.id,
    externalRef: input.externalRef,
    amount: input.amount,
    currency: intent.currency,
    provider: provider.id,
    reason: input.reason ?? null,
    metadata: input.metadata ?? {},
    // The provider half runs after the caller's commit; if it never does (the
    // task dies), the retrier sends it.
    nextActionAt: safetyNet(new Date()),
  });
  if (!row) throw new Error(`refund ${input.externalRef} already exists`);
  await emitRefundEvents(tx, intent, row, null);
  return row;
}

/**
 * Refund part or all of a payment.
 *
 * Row first, provider second — the same two-step every money movement here
 * uses. A crash between them leaves a row that says an attempt was made, which
 * the refund retrier finishes with the same idempotency key (the row is
 * written with its first retry already scheduled); the reverse leaves a payer
 * refunded with nothing recording it.
 *
 * A TRANSIENT provider failure (an outage, a timeout, a 5xx) is not an answer
 * about the refund: the row stays `pending`, the failure is counted on it and
 * the retrier sends it again on a backoff. It is answered as the pending
 * refund it is — never as an error, because Peable has committed to it and
 * will send it: a merchant told "error" might refund the payer some other
 * way. A DEFINITIVE refusal ends it `failed` (`refund.failed`).
 */
export async function createRefund(input: CreateRefundInput): Promise<CreateRefundResult> {
  const { intent } = input;
  if (intent.status !== 'succeeded') {
    throw new PaymentNotRefundableError(intent.status);
  }
  const provider = requireRefundProvider(intent);
  const db = getDb();

  /**
   * An existing row for this reference is either FINISHED or UNSENT.
   *
   * `provider_object_id` tells them apart: a refund that reached the
   * provider has one — whatever its state — and one that did not is `pending`
   * with nothing behind it, which this call sends now (the retrier may also be
   * holding it; the claim below keeps the two from sending at once).
   *
   * The remaining-balance check is NOT re-applied when resuming. This amount
   * was reserved when the row was written and `remainingRefundable` counts
   * pending refunds, so charging it again would refuse every resume.
   */
  const existing = await findRefundByExternalRef(db, input.merchantId, input.externalRef);
  if (existing && (existing.providerObjectId !== null || existing.status !== 'pending')) {
    return { refund: existing, created: false };
  }

  if (!existing) {
    const remaining = await remainingRefundable(intent);
    if (BigInt(input.amount) > BigInt(remaining)) {
      throw new RefundExceedsRemainingError(input.amount, remaining);
    }
  }

  const now = new Date();
  const fresh = existing
    ? null
    : await db.transaction(async (tx) => {
        const row = await insertRefund(tx, {
          publicId: newId('re'),
          merchantId: input.merchantId,
          paymentIntentId: intent.id,
          externalRef: input.externalRef,
          amount: input.amount,
          currency: intent.currency,
          provider: provider.id,
          reason: input.reason ?? null,
          metadata: input.metadata ?? {},
          refundApplicationFee: input.refundApplicationFee ?? false,
          reverseTransfer: input.reverseTransfer ?? false,
          nextActionAt: safetyNet(now),
        });
        // `refund.created` commits with the row (ADR 0001 D7).
        if (row) await emitRefundEvents(tx, intent, row, null);
        return row;
      });
  const inserted =
    existing ??
    fresh ??
    // `null` only from the insert: a concurrent request won the unique index
    // between the read above and the write. Its row is this reference's row.
    (await findRefundByExternalRef(db, input.merchantId, input.externalRef));

  if (!inserted) throw new Error(`refund ${input.externalRef} neither inserted nor found`);
  if (inserted.providerObjectId !== null || inserted.status !== 'pending') {
    return { refund: inserted, created: false };
  }

  const claimed = await claimRefundAttempt(db, inserted.id, {
    now,
    leaseSeconds: REFUND_ATTEMPT_LEASE_SECONDS,
  });
  if (!claimed) {
    // Another task is sending it right now (the retrier, or a concurrent
    // resume): settling it is that task's, and sending it here too would be
    // the race the provider key would have to absorb.
    return { refund: (await findRefundById(db, inserted.id)) ?? inserted, created: false };
  }
  // Only a row this call just wrote is certainly unsent; anything else may
  // have reached the provider in an attempt whose answer was lost.
  const refund = await sendClaimedRefund(claimed, intent, { now, lookupFirst: fresh === null });
  kickWebhookOutbox();
  return { refund, created: true };
}

/** The provider request of a refund row — always from the ROW, so every attempt sends the same one. */
function refundRequest(row: RefundRow, intent: PaymentIntentRow) {
  return {
    intentId: intent.publicId,
    providerObjectId: intent.providerObjectId ?? '',
    refundId: row.publicId,
    // From the ROW, not the request. A resume re-sends the amount the
    // interrupted attempt reserved; taking it from the request would let a
    // retry that mistyped the amount refund a different one under the same
    // reference — and under the same provider idempotency key, which the
    // provider would then refuse as a changed payload.
    amount: { amount: row.amount, currency: intent.currency as CurrencyCode },
    idempotencyKey: `re:${row.publicId}`,
    metadata: { peable_refund_id: row.publicId },
    // From the ROW too, for the reason the amount is: a resume sends what
    // the interrupted attempt recorded.
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.refundApplicationFee ? { refundApplicationFee: true } : {}),
    ...(row.reverseTransfer ? { reverseTransfer: true } : {}),
  };
}

/**
 * Send ONE refund this task has claimed (`claimRefundAttempt` inline,
 * `claimDueRefunds` in the retrier) and record what came of it. Never throws
 * for the provider: a definitive refusal ends the row `failed`, a transient
 * failure is counted and scheduled.
 *
 * `lookupFirst` asks the provider whether it already holds a refund for this
 * row (`peable_refund_id`) before sending: the provider idempotency key
 * (`re:<re_…>`) makes a re-send answer the original only within the
 * provider's key window (Stripe: 24 hours), and the schedule runs for three
 * days. Either way the money moves once.
 */
export async function sendClaimedRefund(
  row: RefundRow,
  intent: PaymentIntentRow,
  options: { readonly now: Date; readonly lookupFirst: boolean },
): Promise<RefundRow> {
  try {
    let provider: PaymentProvider;
    let found: ProviderRefundResult | null = null;
    try {
      provider = requireRefundProvider(intent);
      if (options.lookupFirst && isRefundLookupProvider(provider) && intent.providerObjectId) {
        found = await provider.findRefund({
          paymentObjectId: intent.providerObjectId,
          refundId: row.publicId,
        });
      }
    } catch (error) {
      // A read that failed, or a rail with no key in this mode, says nothing
      // about the refund: never a refusal.
      return await recordTransientRefundFailure(row, intent, error, options.now);
    }

    let result: ProviderRefundResult;
    try {
      result = found ?? (await provider.refund(refundRequest(row, intent)));
    } catch (error) {
      if (error instanceof ProviderError && !error.retryable) {
        // A PERMANENT refusal is recorded and reported, as it always was.
        const failed = await getDb().transaction(async (tx) => {
          const moved = await markRefundFailed(tx, row.id, redactProviderMessage(error.message));
          if (moved) await emitRefundEvents(tx, intent, moved, row.status);
          return moved;
        });
        return failed ?? (await findRefundById(getDb(), row.id)) ?? row;
      }
      // A retryable one is left `pending` and scheduled: marking it failed
      // would tell the merchant the payer's money is not coming when the next
      // attempt would have sent it.
      return await recordTransientRefundFailure(row, intent, error, options.now);
    }
    return await settleRefundFromProvider(row, intent, result);
  } catch (error) {
    // Every write above clears the lease with what it records; a step that
    // threw recorded nothing, so the claim is let go for the next pass.
    await releaseRefundLease(getDb(), row.id).catch(() => undefined);
    throw error;
  }
}

/**
 * The provider's own answer about THIS refund decides the row — not the fact
 * that a call returned. Used by every attempt and by the provider-event drain
 * when an event names a refund this gateway made but whose id it never got to
 * store (the create call timed out).
 *
 * `createRefund` once called `markRefundSucceeded` unconditionally, ignoring
 * `result.state`, which the adapter has always reported: a refund the provider
 * called `pending` was stored as `succeeded`, and one that then FAILED left a
 * payment permanently claiming money had gone back that never did.
 *
 * All three branches record the provider's id, and that is not bookkeeping: it
 * is the only handle a later `refund.updated` can be matched on
 * (`refunds_provider_object_key`). Each is a compare-and-swap (on no provider
 * object, or on `pending`), and the events commit with it.
 */
export async function settleRefundFromProvider(
  row: RefundRow,
  intent: PaymentIntentRow,
  result: ProviderRefundResult,
): Promise<RefundRow> {
  const db = getDb();
  const settled = await db.transaction(async (tx) => {
    if (result.state === 'succeeded') {
      const moved = await markRefundSucceeded(tx, row.id, result.providerObjectId);
      if (moved) await emitRefundEvents(tx, intent, moved, row.status);
      return moved;
    }
    if (result.state === 'failed') {
      const moved = await markRefundFailed(
        tx,
        row.id,
        result.failureCode ?? 'the provider refused the refund',
        result.providerObjectId,
      );
      if (moved) await emitRefundEvents(tx, intent, moved, row.status);
      return moved;
    }
    // PENDING. The object exists, the money has not moved, and the row says
    // exactly that until an authoritative event or reconciliation says
    // otherwise. A retry-state code it carried is cleared, and said.
    const moved = await linkRefundObject(tx, row.id, result.providerObjectId);
    if (moved && row.failureCode !== null) {
      await recordRefundEvent(tx, intent, toRefundDTO(moved, intent.publicId), 'refund.updated', {
        failure_code: row.failureCode,
      });
    }
    return moved;
  });
  // `null`: the row moved meanwhile (the event drain linked it first). The
  // stored row is the answer.
  return settled ?? (await findRefundById(db, row.id)) ?? row;
}

/**
 * Count a TRANSIENT failure on the row and schedule the next attempt, in one
 * compare-and-swap. On the {@link REFUND_RETRY_ALERT_AFTER}-th the refund
 * carries {@link REFUND_PROVIDER_UNAVAILABLE} with its `refund.updated`, and
 * an operator alert is logged; once the schedule is spent, another.
 */
export async function recordTransientRefundFailure(
  row: RefundRow,
  intent: PaymentIntentRow,
  error: unknown,
  now: Date,
): Promise<RefundRow> {
  const db = getDb();
  const attempts = row.failedAttempts + 1;
  const nextActionAt = nextRefundAttemptAt(attempts, now);
  const alert = attempts === REFUND_RETRY_ALERT_AFTER;
  const updated = await db.transaction(async (tx) => {
    const moved = await recordRefundAttemptFailure(tx, row.id, {
      seenAttempts: row.failedAttempts,
      nextActionAt,
      ...(alert ? { failureCode: REFUND_PROVIDER_UNAVAILABLE } : {}),
    });
    if (moved && alert && row.failureCode !== REFUND_PROVIDER_UNAVAILABLE) {
      await recordRefundEvent(tx, intent, toRefundDTO(moved, intent.publicId), 'refund.updated', {
        failure_code: row.failureCode,
      });
    }
    return moved;
  });
  if (!updated) return (await findRefundById(db, row.id)) ?? row;
  const reason = describeFailure(error);
  if (alert || nextActionAt === null) {
    console.error(
      JSON.stringify({
        marker: REFUND_RETRY_ALERT_MARKER,
        stage: nextActionAt === null ? 'exhausted' : 'alert',
        refund: row.publicId,
        payment_intent: intent.publicId,
        livemode: row.livemode,
        provider: row.provider,
        failed_attempts: attempts,
        next_attempt_at: nextActionAt?.toISOString() ?? null,
        error: reason,
      }),
    );
    kickWebhookOutbox();
  } else {
    console.warn(
      `[refunds] ${row.publicId}: provider attempt ${String(attempts)} failed (${reason}); next at ${nextActionAt.toISOString()}`,
    );
  }
  return updated;
}

/** A failure as a log may carry it: a provider's message redacted, never a payload. */
function describeFailure(error: unknown): string {
  if (error instanceof ProviderError) return redactProviderMessage(error.message);
  if (error instanceof RefundsUnavailableError) return error.message;
  return error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error';
}

/** The refund is not one the provider can still cancel. 400. */
export class RefundNotCancelableError extends Error {
  constructor(status: RefundRow['status']) {
    super(`a ${status} refund cannot be canceled`);
    this.name = 'RefundNotCancelableError';
  }
}

/**
 * Cancel a refund the provider still holds. Only a `pending` refund the
 * provider has (Stripe allows it while the refund `requires_action`); the
 * provider decides, and a refusal is a 400 that changes nothing here.
 */
export async function cancelRefund(
  intent: PaymentIntentRow,
  refund: RefundRow,
): Promise<RefundRow> {
  if (refund.status !== 'pending' || refund.providerObjectId === null) {
    throw new RefundNotCancelableError(refund.status);
  }
  const provider = requireRefundProvider(intent);
  if (!isMoneyMirroringProvider(provider)) {
    throw new RefundsUnavailableError(`the ${provider.id} rail cannot cancel refunds`);
  }
  let result: Awaited<ReturnType<typeof provider.cancelRefund>>;
  try {
    result = await provider.cancelRefund({
      providerObjectId: refund.providerObjectId,
      idempotencyKey: `re_cancel:${refund.publicId}`,
    });
  } catch (error) {
    if (error instanceof ProviderError && !error.retryable) {
      throw new RefundNotCancelableError(refund.status);
    }
    throw error;
  }
  if (result.state !== 'canceled') throw new RefundNotCancelableError(refund.status);
  const db = getDb();
  const canceled = await db.transaction(async (tx) => {
    const row = await markRefundCanceled(tx, refund.id);
    if (row) await emitRefundEvents(tx, intent, row, refund.status);
    return row;
  });
  kickWebhookOutbox();
  return canceled ?? (await findRefundByPublicId(db, refund.merchantId, refund.publicId)) ?? refund;
}

/**
 * Tell the merchant what a refund row just did, in the transaction that did it
 * (ADR 0001 D7). Refunds are not PaymentIntent statuses (ADR 0019): the refund
 * carries its own lifecycle, and the CHARGE carries the running total.
 *
 *  - a new row                      → `refund.created`
 *  - a row that reached `succeeded` → `refund.updated`, then `charge.refunded`
 *                                      (the charge whose `amount_refunded` grew)
 *  - a row that reached `failed`    → `refund.failed` (a bank can reject a
 *                                      refund days after it succeeded; the
 *                                      charge's total drops with it)
 *  - anything else                  → `refund.updated` when the status moved
 *
 * The credits the payment bought follow the refund (`followMoneyOnPayment`,
 * ADR 0027 D6): a refund that succeeds voids their unconsumed part, one that
 * fails or is canceled brings back exactly what it voided.
 *
 * Shared with the provider-event drain, which records refunds this gateway did
 * not make.
 */
export async function emitRefundEvents(
  tx: DatabaseOrTransaction,
  intent: PaymentIntentRow,
  refund: RefundRow,
  previous: RefundRow['status'] | null,
): Promise<void> {
  const dto = toRefundDTO(refund, intent.publicId);
  if (previous === null) {
    await recordRefundEvent(tx, intent, dto, 'refund.created');
  } else if (previous === refund.status) {
    return;
  } else if (refund.status === 'failed') {
    await recordRefundEvent(tx, intent, dto, 'refund.failed');
    // A refusal waiting on this refund lets go of its claim: the review is
    // open again, to approve or refuse anew (ADR 0022 D5).
    // Only the refund a refusal made (`review:<prv>`): any other refund of the
    // payment failing says nothing about the refusal.
    if (refund.externalRef?.startsWith(REVIEW_REFUND_REF_PREFIX)) {
      await releaseReviewClose(
        tx,
        {
          paymentIntentId: intent.id,
          publicId: refund.externalRef.slice(REVIEW_REFUND_REF_PREFIX.length),
        },
        ['refunded', 'refunded_as_fraud'],
      );
    }
    // The money did not go back: what this refund voided of the credits the
    // payment bought comes back (ADR 0027 D6). Credits only.
    await followMoneyOnPayment(tx, intent);
    return;
  } else {
    await recordRefundEvent(tx, intent, dto, 'refund.updated');
  }
  if (refund.status === 'canceled') {
    // Canceled before it moved: it voided nothing, and this says so for sure.
    await followMoneyOnPayment(tx, intent);
    return;
  }
  if (refund.status === 'succeeded') {
    // Money went back: the payment's open review is over (ADR 0022 D5).
    await closeReviewIn(
      tx,
      intent,
      refund.reason === 'fraudulent' ? 'refunded_as_fraud' : 'refunded',
    );
    const charge = await findChargeForIntent(tx, intent.id);
    if (charge) {
      const dto = toChargeDTO(charge);
      await recordChargeEvent(tx, intent, dto, 'charge.refunded');
      // The whole payment went back: the one-time purchase it paid is over,
      // and so are the features it granted for a time (ADR 0027 D5).
      if (dto.refunded) await endEntitlementGrantsPaidBy(tx, intent.id);
    }
    // The credits the payment bought go back with it, unconsumed part only
    // (ADR 0027 D6). Credits are not money: this writes credit grants only.
    await followMoneyOnPayment(tx, intent);
  }
}
