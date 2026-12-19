/**
 * Credit reservations and the credit ledger (ADR 0027 D6, slice 2): an app
 * holds credits before a unit of work and settles exactly what it consumed
 * (oxy ADR 0009's reserve → settle | release). Stripe has no reservations;
 * inference needs them.
 *
 * NOT MONEY. Credits cannot be redeemed for money, refunded as cash or spent
 * outside the merchant's apps. Nothing here creates a payment, a charge, a
 * transfer, a money-ledger entry or a FairCoin address, and no money code
 * reads a credit (non-custody is untouched).
 *
 * ## Never overdrawn
 *
 * A reserve LOCKS the customer's live grants of the credit type (in id order)
 * before it reads what they have left, in a later statement, so two reserves
 * of one customer serialize and the second sees the first's holds. The only
 * other debit — the settle of a lapsed hold, {@link debitLapsed} — takes the
 * same locks ({@link lockForSpending}). A settle of a live hold only turns
 * part of it into a settlement and returns the rest, and a release or an
 * expiry returns it all. Writes decide on `status` alone; a reserve closes the
 * customer's lapsed holds itself (each under its own row lock) before it
 * counts.
 *
 * ## Idempotent
 *
 * Every POST is behind the generic `Idempotency-Key` layer (ADR 0014 D3), and
 * a reservation also carries the app's `idempotency_key`, unique per merchant
 * for ever: a reserve retried after a crash finds the reservation it made. A
 * settle or a release is a CAS on `held`; repeating one that already happened
 * answers the reservation unchanged.
 *
 * ## Time
 *
 * "Now" is the customer's clock (`engineNow`). A hold lapses at `expires_at`:
 * the scheduler's pass records the expiry ({@link expireLapsedCreditReservations}),
 * and until it does every read already treats the hold as released. `extend`
 * moves a live hold's `expires_at` later, at most 6 hours from now each time.
 */
import type { CreditBalanceTransaction, CreditReservation } from '@peable.to/shared-types';
import { findCreditTypeByRefForMerchant } from '../../db/billingEngine/creditRepository';
import {
  appendCreditLedger,
  closeCreditReservation,
  type CreditBalanceTransactionRow,
  type CreditReservationRow,
  findCreditReservationByKey,
  findCreditReservationForMerchant,
  findLapsedHeldReservations,
  extendCreditReservationHold,
  grantsHeldBy,
  insertCreditReservation,
  type LedgerEntry,
  lockCreditReservation,
  lockLapsedHeldReservations,
  lockSpendableGrants,
  reservationHolds,
  spendableGrants,
} from '../../db/billingEngine/creditReservationRepository';
import {
  type CustomerRow,
  findLiveCustomerForMerchant,
  findLiveCustomerForOxyAccount,
} from '../../db/customers/customerRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { type DatabaseOrTransaction, getDb, type Transaction } from '../../db/postgres';
import { CREDIT_RESERVATION_EXPIRY } from '../../db/schema/valueSets';
import { newId } from '../../lib/ids';
import { fromUnix, toUnix, toUnixOrNull } from '../../lib/time';
import { previousAttributes } from '../catalog/catalogService';
import { recordEvent } from '../events';
import { kickWebhookOutbox } from '../webhookOutbox';
import { BillingEngineError, invalid, missing } from './errors';
import { engineNow, wallNow } from './runtime';

// ---- Wire --------------------------------------------------------------------------------

/**
 * "Now" for a reservation's customer — its test clock's frozen time read with
 * the row, or the wall clock: `engineNow` without a second read.
 */
function rowNow(row: CreditReservationRow): Date {
  return row.clockFrozenTime ?? wallNow();
}

function hasLapsed(row: CreditReservationRow, now: Date): boolean {
  return row.expiresAt.getTime() <= now.getTime();
}

/**
 * A held reservation past its `expires_at` reads `expired`, closed at
 * `expires_at` — exactly what the sweep will record — so a read never depends
 * on whether the sweep has run.
 */
export function toCreditReservationDTO(row: CreditReservationRow): CreditReservation {
  const lapsed = row.status === 'held' && hasLapsed(row, rowNow(row));
  return {
    id: row.publicId,
    object: 'billing.credit_reservation',
    livemode: row.livemode,
    customer: row.customerPublicId,
    credit_type: row.creditTypePublicId,
    amount: row.amount,
    amount_settled: row.amountSettled,
    status: lapsed ? 'expired' : row.status,
    idempotency_key: row.idempotencyKey,
    expires_at: toUnix(row.expiresAt),
    closed_at: lapsed ? toUnix(row.expiresAt) : toUnixOrNull(row.closedAt),
    metadata: row.metadata,
    created: toUnix(row.createdAt),
    updated: toUnix(row.updatedAt),
  };
}

export function toCreditBalanceTransactionDTO(
  row: CreditBalanceTransactionRow,
): CreditBalanceTransaction {
  return {
    id: row.publicId,
    object: 'billing.credit_balance_transaction',
    livemode: row.livemode,
    customer: row.customerPublicId,
    credit_type: row.creditTypePublicId,
    credit_grant: row.creditGrantPublicId,
    credit_reservation: row.creditReservationPublicId,
    type: row.type,
    amount: row.amount,
    created: toUnix(row.createdAt),
  };
}

// ---- Who --------------------------------------------------------------------------------

/**
 * The customer a request names: `customer` (`cus_…`) or `oxy_account` (its
 * live customer of this merchant, ADR 0027 D4), exactly one. An account with
 * no customer answers `null`: it simply has no credits.
 */
export async function customerNamedBy(
  db: DatabaseOrTransaction,
  merchant: MerchantRow,
  input: { customer?: string | undefined; oxyAccount?: string | undefined },
): Promise<CustomerRow | null> {
  if (input.customer !== undefined && input.oxyAccount !== undefined) {
    throw invalid('name either customer or oxy_account, not both', 'oxy_account');
  }
  if (input.customer !== undefined) {
    const customer = await findLiveCustomerForMerchant(db, input.customer, merchant.id);
    if (!customer) throw missing('customer', 'customer');
    return customer;
  }
  if (input.oxyAccount !== undefined) {
    return findLiveCustomerForOxyAccount(db, merchant.id, input.oxyAccount);
  }
  throw new BillingEngineError(
    'parameter_missing',
    'customer or oxy_account is required',
    'customer',
  );
}

function insufficient(): BillingEngineError {
  return new BillingEngineError(
    'insufficient_credits',
    "the customer's available credits of this type are fewer than the amount; nothing was held or debited",
    'amount',
  );
}

function notHeld(row: CreditReservationRow, doing: string): BillingEngineError {
  return new BillingEngineError(
    'credit_reservation_unexpected_state',
    `this credit reservation is ${row.status}; ${doing}`,
  );
}

async function committed<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
  const result = await getDb().transaction(work);
  kickWebhookOutbox();
  return result;
}

// ---- Closing a hold ---------------------------------------------------------------------

/**
 * `held` → `to` under the reservation's row lock: the ledger rows that say
 * where each grant's hold went, the status CAS and its event, in the caller's
 * transaction. `settled` spends `amountSettled` from the grants in the order
 * the reservation took them and returns the rest.
 */
async function closeHold(
  tx: Transaction,
  row: CreditReservationRow,
  to: 'settled' | 'released' | 'expired',
  options: { readonly closedAt: Date; readonly amountSettled?: bigint },
): Promise<CreditReservationRow> {
  let toSpend = options.amountSettled ?? 0n;
  const entries: LedgerEntry[] = [];
  for (const hold of await reservationHolds(tx, row.id)) {
    const spent = toSpend < hold.amount ? toSpend : hold.amount;
    toSpend -= spent;
    entries.push({ creditGrantId: hold.creditGrantId, type: 'settlement', amount: spent });
    entries.push({
      creditGrantId: hold.creditGrantId,
      type: 'release',
      amount: hold.amount - spent,
    });
  }
  if (toSpend !== 0n) throw new Error(`credit reservation ${row.id} holds less than it says`);
  const closed = await closeCreditReservation(tx, row.id, {
    to,
    closedAt: options.closedAt,
    ...(options.amountSettled !== undefined
      ? { amountSettled: options.amountSettled.toString() }
      : {}),
  });
  if (!closed) throw new Error(`credit reservation ${row.id} left held under its lock`);
  await appendCreditLedger(tx, closed, entries);
  await recordEvent(tx, {
    merchantId: closed.merchantId,
    type: `billing.credit_reservation.${to}`,
    object: toCreditReservationDTO(closed),
  });
  return closed;
}

/** A lapsed hold, closed as `expired` at its own `expires_at`. */
function expireHold(tx: Transaction, row: CreditReservationRow): Promise<CreditReservationRow> {
  return closeHold(tx, row, 'expired', { closedAt: row.expiresAt });
}

// ---- Spending from the balance ------------------------------------------------------------

/**
 * Take every lock a debit of the customer's credits of one type needs, in the
 * one order that cannot deadlock, and close the holds that lapsed:
 *
 * 1. its lapsed held reservations, `SKIP LOCKED` (never waits; one a settle
 *    holds stays counted as held, which only errs towards holding);
 * 2. ONE id-ordered `FOR UPDATE` over the live grants AND every grant those
 *    holds (and `closing`, a hold the caller closes itself) took from.
 *
 * Nobody holds a grant lock while waiting for a reservation lock, and every
 * grant lock is taken in id order, so no two writers wait on each other.
 * Answers the live grants' ids; their remainders are read by a LATER
 * statement ({@link spendableGrants}).
 */
async function lockForSpending(
  tx: Transaction,
  params: {
    readonly customerId: string;
    readonly creditTypeId: string;
    readonly now: Date;
    readonly closing?: CreditReservationRow;
  },
): Promise<string[]> {
  const lapsed = (
    await lockLapsedHeldReservations(tx, {
      customerId: params.customerId,
      creditTypeId: params.creditTypeId,
      now: params.now,
    })
  ).filter((row) => row.id !== params.closing?.id);
  const closing = params.closing ? [params.closing] : [];
  const grantIds = await lockSpendableGrants(tx, {
    customerId: params.customerId,
    creditTypeId: params.creditTypeId,
    now: params.now,
    alsoLock: await grantsHeldBy(
      tx,
      [...closing, ...lapsed].map((row) => row.id),
    ),
  });
  // Holds that lapsed are returned before counting (status is what a write trusts).
  for (const row of lapsed) await expireHold(tx, row);
  return grantIds;
}

/**
 * `amount` from the locked live grants by priority, then earliest expiry
 * (none last), then oldest — read AFTER the lock — as ledger entries of
 * `type`; `insufficient_credits` when they do not cover it.
 */
async function spend(
  tx: Transaction,
  grantIds: readonly string[],
  amount: bigint,
  type: 'reservation' | 'debit',
): Promise<LedgerEntry[]> {
  let left = amount;
  const entries: LedgerEntry[] = [];
  for (const grant of await spendableGrants(tx, grantIds)) {
    if (left === 0n) break;
    const remainder = BigInt(grant.remainder);
    if (remainder <= 0n) continue;
    const take = remainder < left ? remainder : left;
    entries.push({ creditGrantId: grant.id, type, amount: take });
    left -= take;
  }
  if (left > 0n) throw insufficient();
  return entries;
}

// ---- Reserve ----------------------------------------------------------------------------

export async function createCreditReservation(
  merchant: MerchantRow,
  input: {
    customer?: string | undefined;
    oxyAccount?: string | undefined;
    creditType: string;
    amount: string;
    idempotencyKey: string;
    expiresAt?: number | undefined;
    metadata: Record<string, string>;
  },
): Promise<CreditReservationRow> {
  const amount = BigInt(input.amount);
  return committed(async (tx) => {
    const customer = await customerNamedBy(tx, merchant, input);
    const creditType = await findCreditTypeByRefForMerchant(tx, input.creditType, merchant.id);
    if (!creditType) throw missing('credit type', 'credit_type');
    // An Oxy account with no customer of this merchant has no credits.
    if (!customer) throw insufficient();
    const now = await engineNow(tx, customer.testClockId);
    const expiresAt =
      input.expiresAt !== undefined
        ? fromUnix(input.expiresAt)
        : new Date(now.getTime() + CREDIT_RESERVATION_EXPIRY.defaultSeconds * 1000);
    if (
      expiresAt.getTime() <= now.getTime() ||
      expiresAt.getTime() > now.getTime() + CREDIT_RESERVATION_EXPIRY.maxSeconds * 1000
    ) {
      throw invalid(
        `expires_at must be in the future and at most ${CREDIT_RESERVATION_EXPIRY.maxSeconds / 3600} hours ahead`,
        'expires_at',
      );
    }

    // 1. The locks every debit of these grants is taken under.
    const grantIds = await lockForSpending(tx, {
      customerId: customer.id,
      creditTypeId: creditType.id,
      now,
    });

    // 2. A key already used answers its reservation (a retry), whatever its state.
    const sameKey = (row: CreditReservationRow) => {
      if (
        row.customerId !== customer.id ||
        row.creditTypeId !== creditType.id ||
        row.amount !== input.amount
      ) {
        throw keyReused();
      }
      return row;
    };
    const existing = await findCreditReservationByKey(tx, merchant.id, input.idempotencyKey);
    if (existing) return sameKey(existing);

    // 3. Spend by priority, then earliest expiry, then oldest.
    const entries = await spend(tx, grantIds, amount, 'reservation');

    const row = await insertCreditReservation(tx, {
      publicId: newId('crres'),
      merchantId: merchant.id,
      customerId: customer.id,
      creditTypeId: creditType.id,
      amount: input.amount,
      idempotencyKey: input.idempotencyKey,
      expiresAt,
      metadata: input.metadata,
    });
    if (!row) {
      // The same key won a race from another customer or type: it is theirs.
      const winner = await findCreditReservationByKey(tx, merchant.id, input.idempotencyKey);
      if (!winner) throw new Error('credit reservation key conflict without a row');
      return sameKey(winner);
    }
    await appendCreditLedger(tx, row, entries);
    await recordEvent(tx, {
      merchantId: merchant.id,
      type: 'billing.credit_reservation.created',
      object: toCreditReservationDTO(row),
    });
    return row;
  });
}

function keyReused(): BillingEngineError {
  return new BillingEngineError(
    'credit_reservation_key_reused',
    'this idempotency_key already names a reservation for another customer, credit type or amount',
    'idempotency_key',
  );
}

// ---- Settle, extend and release ---------------------------------------------------------

/**
 * Lock the reservation and decide. A held reservation whose hold has lapsed
 * is closed `expired` first and committed — the expiry is a fact whatever the
 * request — and the request then answers from that.
 */
async function onHeld(
  merchant: MerchantRow,
  publicId: string,
  act: (tx: Transaction, row: CreditReservationRow, now: Date) => Promise<CreditReservationRow>,
): Promise<CreditReservationRow> {
  return committed(async (tx) => {
    const row = await lockByPublicId(tx, merchant, publicId);
    const now = rowNow(row);
    if (row.status === 'held' && hasLapsed(row, now)) return expireHold(tx, row);
    return act(tx, row, now);
  });
}

async function lockByPublicId(
  tx: Transaction,
  merchant: MerchantRow,
  publicId: string,
): Promise<CreditReservationRow> {
  const row = await findCreditReservationForMerchant(tx, publicId, merchant.id, {
    forUpdate: true,
  });
  if (!row) throw missing('credit reservation');
  return row;
}

/**
 * `POST …/:id/settle`: spend `amount` (≤ the reserved amount) from the hold
 * and return the rest. A hold that lapsed (swept or not) returned its credits,
 * but the work it covered did consume them: the settle becomes a DIRECT DEBIT
 * of `amount` from the customer's available balance now ({@link debitLapsed}),
 * or `insufficient_credits` with nothing debited.
 */
export async function settleCreditReservation(
  merchant: MerchantRow,
  publicId: string,
  input: { amount: string },
): Promise<CreditReservationRow> {
  const amount = BigInt(input.amount);
  const row = await committed(async (tx) => {
    const locked = await lockByPublicId(tx, merchant, publicId);
    if (locked.status === 'settled' || locked.status === 'released') return locked;
    if (amount > BigInt(locked.amount)) {
      throw invalid('amount must be at most the reserved amount', 'amount');
    }
    const now = rowNow(locked);
    if (locked.status === 'held' && !hasLapsed(locked, now)) {
      return closeHold(tx, locked, 'settled', { closedAt: now, amountSettled: amount });
    }
    return debitLapsed(tx, locked, amount, now);
  });
  // The same settle again is answered; anything else did not happen.
  if (row.status === 'settled' && row.amountSettled === input.amount) return row;
  throw notHeld(row, 'it cannot be settled');
}

/**
 * The settle of a lapsed hold: under the same locks and spending order as a
 * reserve, `amount` is debited from the live grants (`debit` rows) and the
 * reservation moves `expired` → `settled`. A hold still `held` past its
 * expiry is first closed `expired` (its `release` rows and event), so the
 * ledger says what happened: the hold lapsed, then the work was paid.
 */
async function debitLapsed(
  tx: Transaction,
  row: CreditReservationRow,
  amount: bigint,
  now: Date,
): Promise<CreditReservationRow> {
  const scope = { customerId: row.customerId, creditTypeId: row.creditTypeId, now };
  const grantIds = await lockForSpending(tx, { ...scope, closing: row });
  if (row.status === 'held') await expireHold(tx, row);
  const entries = await spend(tx, grantIds, amount, 'debit');
  const settled = await closeCreditReservation(tx, row.id, {
    from: 'expired',
    to: 'settled',
    closedAt: now,
    amountSettled: amount.toString(),
  });
  if (!settled) throw new Error(`credit reservation ${row.id} left expired under its lock`);
  await appendCreditLedger(tx, settled, entries);
  await recordEvent(tx, {
    merchantId: settled.merchantId,
    type: 'billing.credit_reservation.settled',
    object: toCreditReservationDTO(settled),
  });
  return settled;
}

/**
 * `POST …/:id/extend`: a live hold's `expires_at` moves later — no earlier
 * than it is, at most `CREDIT_RESERVATION_EXPIRY.maxSeconds` from now — with
 * `billing.credit_reservation.updated`. The same `expires_at` again changes
 * nothing. A hold that lapsed is recorded expired and refused, as a settled or
 * released one is.
 */
export async function extendCreditReservation(
  merchant: MerchantRow,
  publicId: string,
  input: { expiresAt: number },
): Promise<CreditReservationRow> {
  const expiresAt = fromUnix(input.expiresAt);
  const row = await onHeld(merchant, publicId, async (tx, held, now) => {
    if (held.status !== 'held') return held;
    if (expiresAt.getTime() === held.expiresAt.getTime()) return held;
    if (
      expiresAt.getTime() < held.expiresAt.getTime() ||
      expiresAt.getTime() > now.getTime() + CREDIT_RESERVATION_EXPIRY.maxSeconds * 1000
    ) {
      throw invalid(
        `expires_at must be no earlier than the current one and at most ${CREDIT_RESERVATION_EXPIRY.maxSeconds / 3600} hours from now`,
        'expires_at',
      );
    }
    const extended = await extendCreditReservationHold(tx, held.id, expiresAt);
    if (!extended) throw new Error(`credit reservation ${held.id} left held under its lock`);
    const after = toCreditReservationDTO(extended);
    await recordEvent(tx, {
      merchantId: extended.merchantId,
      type: 'billing.credit_reservation.updated',
      object: after,
      previousAttributes: previousAttributes(toCreditReservationDTO(held), after) ?? undefined,
    });
    return extended;
  });
  if (row.status !== 'held') throw notHeld(row, 'its hold cannot be extended');
  return row;
}

/** `POST …/:id/release`: return everything held. Already released or expired: unchanged. */
export async function releaseCreditReservation(
  merchant: MerchantRow,
  publicId: string,
): Promise<CreditReservationRow> {
  const row = await onHeld(merchant, publicId, async (tx, held, now) =>
    held.status === 'held' ? closeHold(tx, held, 'released', { closedAt: now }) : held,
  );
  if (row.status === 'settled') throw notHeld(row, 'it cannot be released');
  return row;
}

export async function retrieveCreditReservation(
  merchant: MerchantRow,
  publicId: string,
): Promise<CreditReservationRow> {
  const row = await findCreditReservationForMerchant(getDb(), publicId, merchant.id);
  if (!row) throw missing('credit reservation');
  return row;
}

// ---- The sweep --------------------------------------------------------------------------

/**
 * The scheduler's pass (`runBillingEnginePass`): held reservations past
 * `expires_at` on their customer's clock are closed `expired`, each by its
 * CAS under its row lock, recording `billing.credit_reservation.expired`.
 * Reads never wait for this; it makes the ledger and the event say so.
 */
export async function expireLapsedCreditReservations(
  options: { readonly testClockId?: string; readonly limit?: number } = {},
): Promise<number> {
  const db = getDb();
  const ids = await findLapsedHeldReservations(db, {
    limit: options.limit ?? 50,
    ...(options.testClockId ? { testClockId: options.testClockId } : {}),
  });
  let expired = 0;
  for (const id of ids) {
    const moved = await db.transaction(async (tx) => {
      const row = await lockCreditReservation(tx, id);
      if (row?.status !== 'held') return false;
      if (!hasLapsed(row, rowNow(row))) return false;
      await expireHold(tx, row);
      return true;
    });
    if (moved) expired += 1;
  }
  if (expired > 0) kickWebhookOutbox();
  return expired;
}
