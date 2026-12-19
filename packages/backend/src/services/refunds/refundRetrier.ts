/**
 * The refund retrier: a refund whose provider call failed TRANSIENTLY — or
 * never ran, because the task died between the commit and the call — is sent
 * again until the provider answers about it.
 *
 * ## The billing engine's scheduler pattern (ADR 0018 §7), no job table
 *
 * A refund row this gateway writes carries `next_action_at` (its first retry,
 * written with it) and, after each transient failure, the next one from
 * `REFUND_RETRY_DELAYS_MS`. A pass claims the due rows with `FOR UPDATE SKIP
 * LOCKED` and a lease (`lease_expires_at`), so N tasks share them without a
 * leader; the inline attempt of `createRefund` claims its row the same way,
 * so the two never send one refund at once.
 *
 * ## Idempotent by the provider key, not by the lease
 *
 * Every attempt sends the SAME request — amount, reason and flags read from
 * the row — under the SAME provider idempotency key, `re:<re_…>`, after
 * asking the provider whether it already holds a refund carrying this row's
 * `peable_refund_id` (the key's own window is 24 hours at Stripe; the
 * schedule runs three days). A provider that made the refund before a timeout
 * answers that refund, never a second one. Every write is a compare-and-swap
 * on the row still being unsent, so a refund the event drain linked meanwhile
 * is never sent again.
 */
import { findIntentById } from '../../db/payments/paymentIntentRepository';
import { getDb } from '../../db/postgres';
import {
  claimDueRefunds,
  findRefundById,
  releaseRefundLease,
} from '../../db/refunds/refundRepository';
import { kickWebhookOutbox } from '../webhookOutbox';
import {
  REFUND_ATTEMPT_LEASE_SECONDS,
  recordTransientRefundFailure,
  sendClaimedRefund,
} from './refundService';

const PASS_INTERVAL_MS = 30_000;
const BATCH = 50;

/**
 * One pass: claim the refunds due an attempt at `now`, send each. A row whose
 * step throws (not the provider: `sendClaimedRefund` records those) is logged
 * and counted like a transient failure, on the same backoff.
 */
export async function runRefundRetryPass(
  options: { readonly now?: Date; readonly limit?: number } = {},
): Promise<number> {
  const db = getDb();
  const now = options.now ?? new Date();
  const ids = await claimDueRefunds(db, {
    now,
    limit: options.limit ?? BATCH,
    leaseSeconds: REFUND_ATTEMPT_LEASE_SECONDS,
  });
  for (const id of ids) {
    const row = await findRefundById(db, id).catch(() => null);
    const intent = row ? await findIntentById(db, row.paymentIntentId).catch(() => null) : null;
    if (!row || !intent) {
      console.error(`[refund retrier] refund ${id}: the row or its payment could not be read`);
      await releaseRefundLease(db, id).catch(() => undefined);
      continue;
    }
    try {
      await sendClaimedRefund(row, intent, { now, lookupFirst: true });
    } catch (error) {
      // Not the provider (`sendClaimedRefund` records those): a step of ours
      // threw. Counted like a transient failure, so a fault that persists
      // backs off and reaches the operator alert instead of repeating every
      // pass; if even that write fails, the claim is let go for the next pass.
      console.error(`[refund retrier] refund ${row.publicId}: ${(error as Error).message}`);
      await recordTransientRefundFailure(row, intent, error, now).catch(() =>
        releaseRefundLease(db, id).catch(() => undefined),
      );
    }
  }
  if (ids.length > 0) kickWebhookOutbox();
  return ids.length;
}

let timer: ReturnType<typeof setInterval> | undefined;
let running = false;

async function tick(): Promise<void> {
  if (running) return;
  running = true;
  try {
    await runRefundRetryPass();
  } catch (error) {
    console.error(`[refund retrier] pass failed: ${(error as Error).message}`);
  } finally {
    running = false;
  }
}

/** Start the per-process retrier. `.unref()`-ed: it never holds the process open. */
export function startRefundRetrier(intervalMs = PASS_INTERVAL_MS): void {
  if (timer) return;
  timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
}

export function stopRefundRetrier(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
