/**
 * Paid credits (ADR 0027 D6, slice 3): a price's `credit_grant` becomes a
 * credit grant of its buyer when what sold it is PAID, what pays it back (a
 * refund, a credit note, a lost dispute) voids the part of that grant still
 * unconsumed, and what turns out not to have paid it back restores it.
 *
 * NOT MONEY. Credits are app units. Every function here runs inside a
 * transaction the payment, billing, refund or dispute code already opened, and
 * only writes credit grants, their void rows and their events: it never
 * creates or changes a
 * payment, charge, refund, transfer or money-ledger row, and the money code
 * only calls in (the hooks named below).
 *
 * ## Granting — once per paid line
 *
 * - A payment-mode Checkout Session, when it becomes `paid`
 *   (`services/checkout/completion.ts`): one grant per line whose price carries
 *   a `credit_grant`, `amount` × the line's quantity. A subscription-mode
 *   session's charge is its first invoice's payment, which grants below.
 * - An invoice, when it becomes `paid` (`markInvoicePaid`, the one place):
 *   one grant per line whose price carries one and that CHARGES for it — not a
 *   proration, a positive amount, a positive quantity. A recurring price's line
 *   grants for its period: live until the period's end, or `expires_after`
 *   from the period's start. A one-time price's grant never lapses unless
 *   `expires_after` says so (from the payment).
 *
 * The grant names its line (`source_invoice_line_item_id` |
 * `source_checkout_session_line_item_id`, unique): a retried completion or a
 * replayed payment event inserts nothing and records no event.
 *
 * ## Following the money — void what went back, restore what did not
 *
 * For each grant of a paid line, what paid its buyer back is a list of
 * SOURCES, each with a share of the grant:
 *
 *   - a credit note on its invoice line: what it credits of the line, over
 *     the line's net (`net(line)`); one that refunds counts once its refund
 *     SUCCEEDED, and stops counting if that refund later fails;
 *   - a refund of the payment no credit note made, while SUCCEEDED: its amount
 *     over what the payment received (`paid`), pro rata over every line;
 *   - a LOST dispute of the payment: the disputed amount the network took back,
 *     over `paid`, like a refund of it.
 *
 * In creation order, a source's share is the step it adds to its kind's
 * `floor(amount × running total / whole)`, capped at what is left of `amount`,
 * so the shares add up to exactly
 *
 *   target = floor(amount × credited(line) / net(line)) + floor(amount × refunded / paid)
 *
 * capped at `amount`. What each source took is a row of `credit_grant_voids`
 * (grant + source, unique), and the grant's `amount_voided` is their sum.
 * Each counted source's row moves up towards its share by at most the grant's
 * UNCONSUMED rest (`amount` − voided − spent − held: credits in flight are
 * consumed), so what the customer already used is never taken back; when the
 * shares reach `amount` (all of it paid back) the grant is also VOIDED
 * (`voided_at`, held by that source's row), so what a live hold returns later
 * is gone too.
 *
 * When the money did NOT go back after all — the refund fails or is canceled,
 * the credit note is voided (or its refund fails), the dispute is won — the
 * source stops counting and its row is RESTORED in that transaction: exactly
 * the `amount` it voided leaves `amount_voided` (never more: what the customer
 * spent meanwhile stays spent), and `voided_at` clears when it was set by a
 * paid-back source and what still counts no longer pays all of it back (a
 * merchant's own void is never touched). Restored credits on a lapsed grant
 * stay lapsed: they come back to `amount_voided`, never to the balance, and
 * the expiry never moves. Another counted source whose share was short (it
 * found nothing unconsumed) takes from the restored credits first: its money
 * still went back. A restored source is final and never voids that grant
 * again. Voids made before the ledger existed have no row: they stand for the
 * earliest sources' shares and never come back.
 *
 * The whole pass is over the current rows, so re-running it (a replayed
 * event, a second hook) moves nothing. Each move records
 * `billing.credit_grant.updated` with `previous_attributes`, under the grant's
 * row lock (taken in id order, the spending lock's order), in the refund's,
 * the note's, the dispute's or the payment's own transaction.
 *
 * Not granted: a free trial's or a zero-amount period's line charges nothing,
 * so it grants nothing. A FairCoin-paid order is refunded by the merchant
 * outside Peable (Peable holds no FairCoin): nothing here sees that money go
 * back, so it voids no credits.
 */
import type {
  CreditGrantRow,
  CreditGrantVoidRow,
  CreditGrantVoidSource,
} from '../../db/billingEngine/creditRepository';
import {
  insertCreditGrantVoid,
  insertPaidLineCreditGrant,
  listCreditGrantVoids,
  lockGrantsOfPaidLines,
  lostDisputesOf,
  restoreCreditGrantVoids,
  setCreditGrantVoided,
  succeededRefundsOf,
  unconsumedOfGrants,
  updateCreditGrantVoid,
} from '../../db/billingEngine/creditRepository';
import {
  listCreditNoteLines,
  listInvoiceCreditNotes,
} from '../../db/billingEngine/creditNoteRepository';
import {
  findInvoiceByPaymentIntent,
  type InvoiceRow,
  listLines,
} from '../../db/billingEngine/invoiceRepository';
import { findPricesByRowIds, type PriceRow } from '../../db/catalog/priceRepository';
import { findCustomerById } from '../../db/customers/customerRepository';
import {
  type CheckoutSessionRow,
  findSessionByIntentId,
  listLineItems,
} from '../../db/payments/checkoutSessionRepository';
import { findIntentById, type PaymentIntentRow } from '../../db/payments/paymentIntentRepository';
import type { DatabaseOrTransaction } from '../../db/postgres';
import { newId } from '../../lib/ids';
import { previousAttributes } from '../catalog/catalogService';
import { recordEvent } from '../events';
import { toCreditGrantDTO } from './credits';
import { addIntervals } from './periods';
import { engineNow } from './runtime';

/** A grant's name is at most 100 characters (`credit_grants_name_check`). */
const NAME_MAX = 100;

function grantName(description: string | null): string | null {
  const name = description?.trim() ?? '';
  return name.length === 0 ? null : name.slice(0, NAME_MAX);
}

interface PaidLine {
  readonly lineId: string;
  readonly price: PriceRow;
  readonly quantity: number;
  readonly description: string | null;
  /** The billed period, for a recurring price's line. */
  readonly period: { readonly start: Date; readonly end: Date } | null;
}

/** When a paid line's credits lapse (see the module header). */
function expiryOf(line: PaidLine, paidAt: Date): Date | null {
  const config = line.price.creditGrant;
  if (!config) return null;
  const after =
    config.expiresAfterInterval !== null && config.expiresAfterIntervalCount !== null
      ? { interval: config.expiresAfterInterval, count: config.expiresAfterIntervalCount }
      : null;
  if (line.price.type === 'recurring' && line.period) {
    return after ? addIntervals(line.period.start, after.interval, after.count) : line.period.end;
  }
  return after ? addIntervals(paidAt, after.interval, after.count) : null;
}

/** One grant per paid line that carries a config; the lines that already granted grant nothing. */
async function grantForLines(
  tx: DatabaseOrTransaction,
  params: {
    readonly merchantId: string;
    readonly customerId: string;
    readonly source: 'invoice_line_item' | 'checkout_session_line_item';
    readonly lines: readonly PaidLine[];
    readonly paidAt: Date;
  },
): Promise<void> {
  for (const line of params.lines) {
    const config = line.price.creditGrant;
    if (!config || line.quantity <= 0) continue;
    const row = await insertPaidLineCreditGrant(tx, {
      publicId: newId('credgr'),
      merchantId: params.merchantId,
      customerId: params.customerId,
      creditTypeId: config.creditTypeId,
      amount: (BigInt(config.amount) * BigInt(line.quantity)).toString(),
      category: config.category,
      effectiveAt: params.paidAt,
      expiresAt: expiryOf(line, params.paidAt),
      priority: config.priority,
      name: grantName(line.description),
      metadata: {},
      source: { type: params.source, lineId: line.lineId },
    });
    if (!row) continue;
    await recordEvent(tx, {
      merchantId: params.merchantId,
      type: 'billing.credit_grant.created',
      object: toCreditGrantDTO(row),
    });
  }
}

async function pricesById(
  tx: DatabaseOrTransaction,
  ids: readonly (string | null)[],
): Promise<Map<string, PriceRow>> {
  const wanted = ids.filter((id): id is string => id !== null);
  const rows = await findPricesByRowIds(tx, wanted);
  return new Map(rows.filter((row) => row.creditGrant !== null).map((row) => [row.id, row]));
}

/** "Now" on the customer's clock (its test clock, or the wall clock). */
async function customerNow(tx: DatabaseOrTransaction, customerId: string): Promise<Date> {
  const customer = await findCustomerById(tx, customerId);
  if (!customer) throw new Error('a paid order without its customer');
  return engineNow(tx, customer.testClockId);
}

// ---- Granting -------------------------------------------------------------------------------

/**
 * A payment-mode Checkout Session just became PAID: grant each line's credits,
 * in the transaction that recorded it. Lines with no catalog price (`price_data`)
 * or whose price grants nothing are skipped.
 */
export async function grantCreditsForPaidSession(
  tx: DatabaseOrTransaction,
  session: CheckoutSessionRow,
): Promise<void> {
  if (session.mode !== 'payment' || session.paymentStatus !== 'paid') return;
  const lines = await listLineItems(tx, session.id);
  const prices = await pricesById(
    tx,
    lines.map((line) => line.priceId),
  );
  if (prices.size === 0) return;
  if (session.customerId === null) {
    // Completion creates the customer of a session that sells credits; never
    // fail the payment's own transaction over credits.
    process.emitWarning(`checkout session ${session.publicId} sold credits without a customer`);
    return;
  }
  const paidLines: PaidLine[] = lines.flatMap((line) => {
    const price = line.priceId ? prices.get(line.priceId) : undefined;
    return price
      ? [
          {
            lineId: line.id,
            price,
            quantity: line.quantity,
            description: line.description,
            period: null,
          },
        ]
      : [];
  });
  await grantForLines(tx, {
    merchantId: session.merchantId,
    customerId: session.customerId,
    source: 'checkout_session_line_item',
    lines: paidLines,
    paidAt: await customerNow(tx, session.customerId),
  });
}

/** Whether any line of the session would grant credits when paid (so it needs a customer). */
export async function sessionSellsCredits(
  tx: DatabaseOrTransaction,
  session: CheckoutSessionRow,
): Promise<boolean> {
  if (session.mode !== 'payment') return false;
  const lines = await listLineItems(tx, session.id);
  return (
    (
      await pricesById(
        tx,
        lines.map((line) => line.priceId),
      )
    ).size > 0
  );
}

/**
 * An invoice just became PAID (`markInvoicePaid`): grant each charged line's
 * credits at `now` (the invoice's clock), then apply what its credit notes
 * already took back (a pre-payment note on a line voids that part at once).
 */
export async function grantCreditsForPaidInvoice(
  tx: DatabaseOrTransaction,
  invoice: InvoiceRow,
  now: Date,
): Promise<void> {
  const lines = await listLines(tx, invoice.id);
  const prices = await pricesById(
    tx,
    lines.map((line) => line.priceId),
  );
  if (prices.size === 0) return;
  const paidLines: PaidLine[] = lines.flatMap((line) => {
    const price = line.priceId ? prices.get(line.priceId) : undefined;
    // A proration settles a change of plan, not a unit sold; a credit or a
    // free line charges nothing.
    if (!price || line.proration || BigInt(line.amount) <= 0n) return [];
    return [
      {
        lineId: line.id,
        price,
        quantity: line.quantity ?? 1,
        description: line.description,
        period: { start: line.periodStart, end: line.periodEnd },
      },
    ];
  });
  await grantForLines(tx, {
    merchantId: invoice.merchantId,
    customerId: invoice.customerId,
    source: 'invoice_line_item',
    lines: paidLines,
    paidAt: now,
  });
  await followMoneyOnInvoice(tx, invoice);
}

// ---- Following the money back ---------------------------------------------------------------

/** floor(amount × part / whole), 0 when nothing was paid. */
function share(amount: bigint, part: bigint, whole: bigint): bigint {
  if (whole <= 0n || part <= 0n) return 0n;
  return (amount * part) / whole;
}

/** One thing that paid the buyer back, as one grant sees it. */
interface PaidBack {
  readonly source: CreditGrantVoidSource;
  /** What went back: of the grant's invoice line (`line`) or of the whole payment. */
  readonly part: bigint;
  readonly of: 'line' | 'payment';
}

const keyOf = (source: CreditGrantVoidSource): string => `${source.type}:${source.id}`;

/**
 * Each source's share of a grant's `amount`, in creation order (the sources'
 * ids are uuid v7): the step its part adds to its kind's
 * `floor(amount × running total / whole)`, capped so the shares never add up
 * to more than `amount`. They add up to exactly the module header's `target`.
 */
function sharesOf(
  amount: bigint,
  paidBack: readonly PaidBack[],
  wholes: { readonly line: bigint; readonly payment: bigint },
): Map<string, bigint> {
  const shares = new Map<string, bigint>();
  const running = { line: 0n, payment: 0n };
  let total = 0n;
  const ordered = [...paidBack].sort((a, b) =>
    a.source.id < b.source.id ? -1 : a.source.id > b.source.id ? 1 : 0,
  );
  for (const back of ordered) {
    const whole = wholes[back.of];
    const before = share(amount, running[back.of], whole);
    running[back.of] += back.part;
    const step = share(amount, running[back.of], whole) - before;
    const left = amount - total;
    const taken = step < left ? step : left;
    total += taken;
    shares.set(keyOf(back.source), taken);
  }
  return shares;
}

const sum = (values: Iterable<bigint>): bigint => {
  let total = 0n;
  for (const value of values) total += value;
  return total;
};

/**
 * Bring ONE locked grant in line with what is paid back now (the module
 * header): restore the rows of sources that no longer count, then let each
 * counted source take its share's missing part from the unconsumed rest, and
 * set or clear `voided_at`. One `billing.credit_grant.updated` when the grant
 * moved. Idempotent: a second run finds every row where the first left it.
 */
async function followMoney(
  tx: DatabaseOrTransaction,
  grant: CreditGrantRow,
  paidBack: readonly PaidBack[],
  wholes: { readonly line: bigint; readonly payment: bigint },
  rows: readonly CreditGrantVoidRow[],
  unconsumed: bigint,
  now: Date,
): Promise<void> {
  const amount = BigInt(grant.amount);
  // A restored source is final (a failed refund, a voided note, a won dispute).
  const restored = new Set(
    rows.filter((row) => row.restoredAt !== null).map((row) => keyOf(row.source)),
  );
  const shares = sharesOf(
    amount,
    paidBack.filter((back) => !restored.has(keyOf(back.source))),
    wholes,
  );
  const active = rows.filter((row) => row.restoredAt === null);
  const gone = active.filter((row) => !shares.has(keyOf(row.source)));
  const kept = new Map(
    active.filter((row) => shares.has(keyOf(row.source))).map((row) => [keyOf(row.source), row]),
  );
  const already = BigInt(grant.amountVoided);
  const returned = sum(gone.map((row) => row.amount));
  // What was voided before this ledger existed has no row: it stands for the
  // earliest sources' shares and never comes back.
  let unrecorded = already - sum(active.map((row) => row.amount));
  if (unrecorded < 0n) throw new Error(`credit grant ${grant.publicId} voided less than its rows`);

  const full = sum(shares.values()) >= amount;
  const lapsed = grant.expiresAt !== null && grant.expiresAt.getTime() <= now.getTime();
  const holder = active.find((row) => row.voidsGrant);
  // `voided_at` is ours when a void row holds it; the merchant's own void is never touched.
  const ours = grant.voidedAt !== null && holder !== undefined;
  // `undefined`: unchanged. A lapsed grant's rest already went with it.
  let voidedAt: Date | null | undefined;
  if (grant.voidedAt === null) {
    if (full && !lapsed) voidedAt = now;
  } else if (ours && !full) {
    voidedAt = null;
  }
  const live = grant.voidedAt === null || voidedAt === null;
  let room = !live || lapsed ? 0n : unconsumed + returned;

  const takes = new Map<string, bigint>();
  let taken = 0n;
  let last: string | undefined;
  for (const [key, wanted] of shares) {
    last = key;
    const have = kept.get(key)?.amount ?? 0n;
    let gap = wanted - have;
    if (gap <= 0n) continue;
    const covered = gap < unrecorded ? gap : unrecorded;
    unrecorded -= covered;
    gap -= covered;
    const take = gap < room ? gap : room;
    room -= take;
    taken += take;
    if (take > 0n) takes.set(key, have + take);
  }
  // The source whose share completed the grant holds its `voided_at`; when
  // the holder is restored and the rest still pays all of it back, the last
  // source takes it over.
  const newHolder =
    voidedAt instanceof Date || (ours && full && holder !== undefined && gone.includes(holder))
      ? last
      : undefined;

  await restoreCreditGrantVoids(
    tx,
    gone.map((row) => row.id),
    now,
  );
  if (voidedAt === null) {
    for (const row of kept.values()) {
      if (row.voidsGrant) await updateCreditGrantVoid(tx, row.id, { voidsGrant: false });
    }
  }
  const touched = new Set([...takes.keys(), ...(newHolder !== undefined ? [newHolder] : [])]);
  for (const key of touched) {
    const back = paidBack.find((candidate) => keyOf(candidate.source) === key);
    if (!back) continue;
    const row = kept.get(key);
    const voidsGrant = key === newHolder;
    if (row) {
      await updateCreditGrantVoid(tx, row.id, {
        ...(takes.has(key) ? { amount: takes.get(key) } : {}),
        ...(voidsGrant ? { voidsGrant: true } : {}),
      });
    } else {
      await insertCreditGrantVoid(tx, {
        creditGrantId: grant.id,
        source: back.source,
        amount: takes.get(key) ?? 0n,
        voidsGrant,
      });
    }
  }

  const amountVoided = already - returned + taken;
  if (amountVoided === already && voidedAt === undefined) return;
  const updated = await setCreditGrantVoided(tx, grant.id, {
    amountVoided,
    ...(voidedAt !== undefined ? { voidedAt } : {}),
  });
  const before = toCreditGrantDTO(grant);
  const after = toCreditGrantDTO(updated);
  const previous = previousAttributes(before, after);
  if (!previous) return;
  await recordEvent(tx, {
    merchantId: grant.merchantId,
    type: 'billing.credit_grant.updated',
    object: after,
    previousAttributes: previous,
  });
}

/** A payment's sources that count for every line: its refunds no note made, and its lost disputes. */
async function paymentPaidBack(
  tx: DatabaseOrTransaction,
  refunds: readonly { readonly id: string; readonly amount: bigint }[],
  intent: PaymentIntentRow | null,
): Promise<PaidBack[]> {
  const lost = intent ? await lostDisputesOf(tx, intent.id) : [];
  return [
    ...refunds.map((refund) => ({
      source: { type: 'refund' as const, id: refund.id },
      part: refund.amount,
      of: 'payment' as const,
    })),
    ...lost.map((dispute) => ({
      source: { type: 'dispute' as const, id: dispute.id },
      part: dispute.amount,
      of: 'payment' as const,
    })),
  ];
}

/**
 * Bring the grants of an invoice's lines in line with what its payer has had
 * back: its issued credit notes (one that refunds, once that refund
 * succeeded) per line, and the payment's other succeeded refunds and lost
 * disputes pro rata — voiding more, or restoring what a source that no longer
 * counts had voided. In the note's, the refund's, the dispute's or the
 * payment's transaction. Idempotent.
 */
export async function followMoneyOnInvoice(
  tx: DatabaseOrTransaction,
  invoice: InvoiceRow,
): Promise<void> {
  const lines = await listLines(tx, invoice.id);
  const grants = await lockGrantsOfPaidLines(tx, {
    type: 'invoice_line_item',
    lineIds: lines.map((line) => line.id),
  });
  if (grants.length === 0) return;
  const intent = invoice.paymentIntentId ? await findIntentById(tx, invoice.paymentIntentId) : null;
  const refunds = intent ? await succeededRefundsOf(tx, intent.id) : [];
  const allNotes = await listInvoiceCreditNotes(tx, invoice.id);
  // A note's refund is the one it links, or (before the link is written) the
  // one made under its id. Such a refund is the note's, never the payment's
  // own, whatever became of the note.
  const refundOfNote = (note: (typeof allNotes)[number]) =>
    refunds.find((refund) => refund.id === note.refundId || refund.externalRef === note.publicId);
  const claimed = new Set(
    allNotes.flatMap((note) => {
      const refund = refundOfNote(note);
      return refund ? [refund.id] : [];
    }),
  );
  // A note whose refund never succeeded (or later failed) does not count.
  const counted = allNotes.filter(
    (note) =>
      note.status === 'issued' &&
      (BigInt(note.refundAmount) === 0n || refundOfNote(note) !== undefined),
  );
  const noteLines = await listCreditNoteLines(
    tx,
    counted.map((note) => note.id),
  );
  const ofPayment = await paymentPaidBack(
    tx,
    refunds.filter((refund) => !claimed.has(refund.id)),
    intent,
  );
  const paid = intent ? BigInt(intent.amountReceived) : 0n;
  const unconsumed = await unconsumedOfGrants(
    tx,
    grants.map((grant) => grant.id),
  );
  const rows = await listCreditGrantVoids(
    tx,
    grants.map((grant) => grant.id),
  );
  const now = await customerNow(tx, invoice.customerId);
  for (const grant of grants) {
    const line = lines.find(
      (candidate) => candidate.publicId === grant.sourceInvoiceLineItemPublicId,
    );
    if (!line) continue;
    const net = BigInt(line.amount) - BigInt(line.discountAmount);
    const ofLine: PaidBack[] = counted.flatMap((note) => {
      const part = sum(
        noteLines
          .filter(
            (noteLine) =>
              noteLine.creditNoteId === note.id && noteLine.invoiceLineItemId === line.id,
          )
          .map((noteLine) => BigInt(noteLine.amount)),
      );
      return part > 0n ? [{ source: { type: 'credit_note', id: note.id }, part, of: 'line' }] : [];
    });
    await followMoney(
      tx,
      grant,
      [...ofLine, ...ofPayment],
      { line: net, payment: paid },
      rows.filter((row) => row.creditGrantId === grant.id),
      unconsumed.get(grant.id) ?? 0n,
      now,
    );
  }
}

/** The same for a payment-mode Checkout Session's lines: its payment's refunds and lost disputes, pro rata. */
async function followMoneyOnSession(
  tx: DatabaseOrTransaction,
  session: CheckoutSessionRow,
  intent: PaymentIntentRow,
): Promise<void> {
  const lines = await listLineItems(tx, session.id);
  const grants = await lockGrantsOfPaidLines(tx, {
    type: 'checkout_session_line_item',
    lineIds: lines.map((line) => line.id),
  });
  const first = grants[0];
  if (!first) return;
  const paidBack = await paymentPaidBack(tx, await succeededRefundsOf(tx, intent.id), intent);
  const paid = BigInt(intent.amountReceived);
  const unconsumed = await unconsumedOfGrants(
    tx,
    grants.map((grant) => grant.id),
  );
  const rows = await listCreditGrantVoids(
    tx,
    grants.map((grant) => grant.id),
  );
  const now = await customerNow(tx, first.customerId);
  for (const grant of grants) {
    await followMoney(
      tx,
      grant,
      paidBack,
      { line: 0n, payment: paid },
      rows.filter((row) => row.creditGrantId === grant.id),
      unconsumed.get(grant.id) ?? 0n,
      now,
    );
  }
}

/**
 * Money moved on this payment — a refund succeeded, failed or was canceled
 * (`emitRefundEvents`), a dispute was lost or won (the dispute drain,
 * `closeDispute`) — in that move's transaction: bring the credits the payment
 * bought in line with it — a payment-mode session's lines, or the invoice it
 * paid.
 */
export async function followMoneyOnPayment(
  tx: DatabaseOrTransaction,
  intent: PaymentIntentRow,
): Promise<void> {
  const session = await findSessionByIntentId(tx, intent.id);
  if (session?.mode === 'payment') {
    await followMoneyOnSession(tx, session, intent);
  }
  const invoice = await findInvoiceByPaymentIntent(tx, intent.id);
  if (invoice) await followMoneyOnInvoice(tx, invoice);
}
