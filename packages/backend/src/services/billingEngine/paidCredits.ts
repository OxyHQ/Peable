/**
 * Paid credits (ADR 0027 D6, slice 3): a price's `credit_grant` becomes a
 * credit grant of its buyer when what sold it is PAID, and what pays it back
 * (a refund, a credit note) voids the part of that grant still unconsumed.
 *
 * NOT MONEY. Credits are app units. Every function here runs inside a
 * transaction the payment, billing or refund code already opened, and only
 * writes credit grants and their events: it never creates or changes a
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
 * ## Voiding — never more than unconsumed, never brought back
 *
 * For each grant of a paid line the credits a payer has had back are
 *
 *   target = floor(amount × credited(line) / net(line))     (credit notes on its invoice line)
 *          + floor(amount × refunded / paid)                 (refunds of the payment, pro rata)
 *
 * capped at `amount`, where `credited` counts the line's lines of the invoice's
 * issued credit notes (a note that refunds counts once its refund SUCCEEDED),
 * `refunded` the payment's succeeded refunds no credit note made, and `paid`
 * what the payment received. A checkout line has no credit notes. The grant's
 * `amount_voided` moves up towards `target` by at most its UNCONSUMED rest
 * (`amount` − voided − spent − held: credits in flight are consumed), so what
 * the customer already used is never taken back; when `target` reaches
 * `amount` (all of it paid back) the grant is also VOIDED (`voided_at`), so
 * what a live hold returns later is gone too. The formula is over totals, so
 * re-running it (a replayed event, a second hook) moves nothing, and a refund
 * that later fails, or a credit note voided later, never brings credits back.
 *
 * Each move records `billing.credit_grant.updated` with `previous_attributes`,
 * under the grant's row lock (taken in id order, the spending lock's order),
 * in the refund's, the note's or the payment's own transaction.
 */
import type { CreditGrantRow } from '../../db/billingEngine/creditRepository';
import {
  insertPaidLineCreditGrant,
  lockGrantsOfPaidLines,
  setCreditGrantVoided,
  succeededRefundsOf,
  unconsumedOfGrants,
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
  await voidCreditsPaidBackOnInvoice(tx, invoice);
}

// ---- Voiding --------------------------------------------------------------------------------

/** floor(amount × part / whole), 0 when nothing was paid. */
function share(amount: bigint, part: bigint, whole: bigint): bigint {
  if (whole <= 0n || part <= 0n) return 0n;
  return (amount * part) / whole;
}

/**
 * Move one LOCKED grant's `amount_voided` towards `target` by at most its
 * unconsumed rest, and void it when `target` is all of it.
 */
async function voidTowards(
  tx: DatabaseOrTransaction,
  grant: CreditGrantRow,
  target: bigint,
  unconsumed: bigint,
  now: Date,
): Promise<void> {
  if (grant.voidedAt !== null) return;
  const amount = BigInt(grant.amount);
  const capped = target < amount ? target : amount;
  const already = BigInt(grant.amountVoided);
  const lapsed = grant.expiresAt !== null && grant.expiresAt.getTime() <= now.getTime();
  // A lapsed grant's rest already went with it: nothing left to take.
  const room = lapsed || unconsumed <= 0n ? 0n : unconsumed;
  const wanted = capped - already;
  const take = wanted <= 0n ? 0n : wanted < room ? wanted : room;
  const full = capped >= amount && !lapsed;
  if (take === 0n && !full) return;
  const updated = await setCreditGrantVoided(tx, grant.id, {
    amountVoided: already + take,
    ...(full ? { voidedAt: now } : {}),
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

/**
 * Bring the grants of an invoice's lines in line with what its payer has had
 * back: its issued credit notes (one that refunds, once that refund
 * succeeded) per line, and the payment's other succeeded refunds pro rata.
 * In the note's, the refund's or the payment's transaction. Idempotent.
 */
export async function voidCreditsPaidBackOnInvoice(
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
  const counted = allNotes.filter(
    (note) =>
      note.status === 'issued' &&
      (BigInt(note.refundAmount) === 0n || refundOfNote(note) !== undefined),
  );
  const noteLines = await listCreditNoteLines(
    tx,
    counted.map((note) => note.id),
  );
  const refunded = refunds
    .filter((refund) => !claimed.has(refund.id))
    .reduce((sum, refund) => sum + refund.amount, 0n);
  const paid = intent ? BigInt(intent.amountReceived) : 0n;
  const unconsumed = await unconsumedOfGrants(
    tx,
    grants.map((grant) => grant.id),
  );
  const now = await customerNow(tx, invoice.customerId);
  for (const grant of grants) {
    const line = lines.find(
      (candidate) => candidate.publicId === grant.sourceInvoiceLineItemPublicId,
    );
    if (!line) continue;
    const amount = BigInt(grant.amount);
    const net = BigInt(line.amount) - BigInt(line.discountAmount);
    const credited = noteLines
      .filter((noteLine) => noteLine.invoiceLineItemId === line.id)
      .reduce((sum, noteLine) => sum + BigInt(noteLine.amount), 0n);
    const target = share(amount, credited, net) + share(amount, refunded, paid);
    await voidTowards(tx, grant, target, unconsumed.get(grant.id) ?? 0n, now);
  }
}

/** The same for a payment-mode Checkout Session's lines: its payment's refunds, pro rata. */
async function voidCreditsPaidBackOnSession(
  tx: DatabaseOrTransaction,
  session: CheckoutSessionRow,
  intent: PaymentIntentRow,
): Promise<void> {
  const lines = await listLineItems(tx, session.id);
  const grants = await lockGrantsOfPaidLines(tx, {
    type: 'checkout_session_line_item',
    lineIds: lines.map((line) => line.id),
  });
  if (grants.length === 0) return;
  const refunded = (await succeededRefundsOf(tx, intent.id)).reduce(
    (sum, refund) => sum + refund.amount,
    0n,
  );
  const paid = BigInt(intent.amountReceived);
  const unconsumed = await unconsumedOfGrants(
    tx,
    grants.map((grant) => grant.id),
  );
  const first = grants[0];
  if (!first) return;
  const now = await customerNow(tx, first.customerId);
  for (const grant of grants) {
    const target = share(BigInt(grant.amount), refunded, paid);
    await voidTowards(tx, grant, target, unconsumed.get(grant.id) ?? 0n, now);
  }
}

/**
 * A refund of this payment just SUCCEEDED (`emitRefundEvents`, in its
 * transaction): void what it paid back of the credits the payment bought —
 * a payment-mode session's lines, or the invoice it paid.
 */
export async function voidCreditsForRefundedPayment(
  tx: DatabaseOrTransaction,
  intent: PaymentIntentRow,
): Promise<void> {
  const session = await findSessionByIntentId(tx, intent.id);
  if (session?.mode === 'payment') {
    await voidCreditsPaidBackOnSession(tx, session, intent);
  }
  const invoice = await findInvoiceByPaymentIntent(tx, intent.id);
  if (invoice) await voidCreditsPaidBackOnInvoice(tx, invoice);
}
