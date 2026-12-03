/**
 * The drain: stored provider events become payment state.
 *
 * `ingress.ts` answers the provider in milliseconds and writes the event down.
 * This is what happens next, on this gateway's own clock rather than on
 * Stripe's. Without it the card rail charges a payer and never settles the
 * payment — the events arrive, verify, and sit in a table nobody reads.
 *
 * Shaped like `webhookOutbox` next door, with one deliberate difference: there
 * is **no lease**. The outbox makes an outbound HTTP call whose duration is not
 * bounded by anything this process controls, so two dispatchers claiming one
 * row would deliver twice. A pass here does database work only, and the
 * idempotency is structural — `applyEvent` short-circuits when the intent is
 * already at the target status, so a second processor re-running an event finds
 * the work done and marks it handled. Adding a lease would buy nothing and
 * would add a way for a killed process to hold rows.
 */
import { getDb } from '../db/postgres';
import { findUnprocessedProviderEvents } from '../db/providers/providerEventRepository';
import { processProviderEvent } from './providers/eventProcessor';

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_BATCH_SIZE = 50;

/** How long a failed or unmatched event is left alone, doubling per retry up to the cap. */
const DEFER_INITIAL_MS = 10_000;
const DEFER_MAX_MS = 10 * 60_000;
/** A ledger never grows past this: the oldest entries are forgotten first. */
const DEFER_MAX_ENTRIES = 5_000;

/**
 * The events the drain is backing off from.
 *
 * An event that fails or names an object nobody claims stays unprocessed, on
 * purpose (an operator sees it; an unlinked create may still commit). But it
 * is also the OLDEST unprocessed row, and the drain reads oldest first: a
 * batch's worth of such rows was fetched on every pass and nothing behind it
 * was ever examined. The first live card payment settled nothing for exactly
 * that reason — fifty unrelated `capability.updated` rows held the batch.
 *
 * In memory, on purpose: a restart simply tries them all again, and no
 * migration stands between this and a settled payment.
 */
export class DrainDeferrals {
  private readonly entries = new Map<string, { until: number; delayMs: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The ids to leave out of this pass's batch. */
  active(): string[] {
    const at = this.now();
    const ids: string[] = [];
    for (const [id, entry] of this.entries) if (entry.until > at) ids.push(id);
    return ids;
  }

  defer(id: string): void {
    const previous = this.entries.get(id);
    const delayMs = previous ? Math.min(previous.delayMs * 2, DEFER_MAX_MS) : DEFER_INITIAL_MS;
    this.entries.delete(id);
    this.entries.set(id, { until: this.now() + delayMs, delayMs });
    if (this.entries.size > DEFER_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  settle(id: string): void {
    this.entries.delete(id);
  }
}

export interface DrainPassOptions {
  readonly batchSize?: number;
  /** Back off from events that fail or match nothing, so they never starve newer ones. */
  readonly deferrals?: DrainDeferrals;
}

export interface DrainPassResult {
  readonly examined: number;
  readonly applied: number;
  /** Already at the target status — a provider redelivery. */
  readonly noop: number;
  /** An event type this drain does not act on. */
  readonly skipped: number;
  /** Names an object no intent claims. Stays for the next pass. */
  readonly unmatched: number;
  readonly failed: number;
}

/**
 * One pass over the unprocessed events, oldest first.
 *
 * Sequential rather than concurrent, and that is the point: two events about
 * one payment (`processing` then `succeeded`) arrive in order and mean
 * different things applied in the wrong one. Concurrency here would buy
 * throughput this gateway does not need and would make the ordering a race.
 *
 * "Oldest first" is ARRIVAL order: same-millisecond events are tie-broken by
 * `provider_events.received_seq`, never by the uuid v7 `id`, which is random
 * within its millisecond (`findUnprocessedProviderEvents`).
 */
export async function runProviderEventDrainPass(
  options: DrainPassOptions = {},
): Promise<DrainPassResult> {
  const events = await findUnprocessedProviderEvents(
    getDb(),
    options.batchSize ?? DEFAULT_BATCH_SIZE,
    options.deferrals?.active() ?? [],
  );

  let applied = 0;
  let noop = 0;
  let skipped = 0;
  let unmatched = 0;
  let failed = 0;

  for (const event of events) {
    const outcome = await processProviderEvent(event);
    if (outcome.kind === 'failed' || outcome.kind === 'unmatched') {
      options.deferrals?.defer(event.id);
    } else {
      options.deferrals?.settle(event.id);
    }
    switch (outcome.kind) {
      case 'applied':
        applied += 1;
        break;
      case 'noop':
        noop += 1;
        break;
      case 'no_mapping':
        skipped += 1;
        break;
      case 'unmatched':
        unmatched += 1;
        break;
      case 'failed':
        failed += 1;
        break;
    }
  }

  const progress = { examined: events.length, applied, noop, skipped, unmatched, failed };
  return progress;
}

let timer: ReturnType<typeof setInterval> | null = null;

export interface StartDrainOptions extends DrainPassOptions {
  readonly intervalMs?: number;
}

export function startProviderEventDrain(options: StartDrainOptions = {}): void {
  if (timer !== null) return;
  let running = false;
  const deferrals = options.deferrals ?? new DrainDeferrals();
  timer = setInterval(() => {
    if (running) return;
    running = true;
    void runProviderEventDrainPass({ ...options, deferrals })
      .catch((error: unknown) => {
        process.emitWarning(
          `Peable provider event drain tick failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      })
      .finally(() => {
        running = false;
      });
  }, options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  // Same as the settlement watcher's and the outbox's: the loop must never be
  // the reason a process or a test run refuses to exit.
  timer.unref?.();
}

export function stopProviderEventDrain(): void {
  if (timer === null) return;
  clearInterval(timer);
  timer = null;
}
