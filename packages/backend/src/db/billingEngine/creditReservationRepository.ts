import { and, asc, eq, gt, inArray, isNull, lte, or, type SQL, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type {
  CreditBalanceTransactionType,
  CreditReservationStatus,
} from '@peable.to/shared-types';
import {
  creditBalanceTransactions,
  creditGrants,
  creditReservations,
  customers,
  testClocks,
} from '../schema';
import type { DatabaseOrTransaction } from '../postgres';
import { keyset, type KeysetPage } from '../keyset';
import { creditReservationsInScope } from '../appScope';
import type { AppScope } from '../../lib/appScope';
import { merchantLivemodeOf } from '../merchants/merchantLivemode';
import { newId } from '../../lib/ids';
import { nowMs, orderedId, requiredPublicIdOf } from './columns';

/**
 * Credit reservations and the credit ledger (ADR 0027 D6, slice 2). Every
 * lookup by a wire id is scoped to the merchant in the same statement.
 *
 * ## The arithmetic
 *
 * Every movement is a `credit_balance_transactions` row against ONE grant:
 *
 *   remainder(grant) = amount − amount_voided − Σ settlement − Σ debit − Σ reservation of its HELD reservations
 *
 * A `release` row only records where the rest of a hold went: once a
 * reservation leaves `held`, its `reservation` rows stop counting and only its
 * `settlement` rows remain. A `debit` spends straight from a grant: the
 * settle of a reservation whose hold had lapsed. A write decides on `status` alone (under the
 * grants' row locks, see {@link lockSpendableGrants}); a read also treats a
 * hold past `expires_at` as released ({@link heldAt}), so it is right before
 * the sweep records the expiry.
 */

// ---- Reservations --------------------------------------------------------------------

export interface CreditReservationRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly customerId: string;
  readonly customerPublicId: string;
  readonly creditTypeId: string;
  readonly creditTypePublicId: string;
  readonly amount: string;
  readonly amountSettled: string | null;
  readonly status: CreditReservationStatus;
  readonly idempotencyKey: string;
  readonly expiresAt: Date;
  readonly closedAt: Date | null;
  readonly metadata: Record<string, string>;
  /** The customer's test clock's frozen time, or `null` for the wall clock: what "now" is for it. */
  readonly clockFrozenTime: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const CR = 'credit_reservations';
const CREDIT_RESERVATION_COLUMNS = {
  id: creditReservations.id,
  publicId: creditReservations.publicId,
  merchantId: creditReservations.merchantId,
  livemode: merchantLivemodeOf(creditReservations.merchantId),
  customerId: creditReservations.customerId,
  customerPublicId: requiredPublicIdOf('customers', CR, 'customer_id'),
  creditTypeId: creditReservations.creditTypeId,
  creditTypePublicId: requiredPublicIdOf('credit_types', CR, 'credit_type_id'),
  amount: creditReservations.amount,
  amountSettled: creditReservations.amountSettled,
  status: sql<CreditReservationStatus>`${creditReservations.status}`,
  idempotencyKey: creditReservations.idempotencyKey,
  expiresAt: creditReservations.expiresAt,
  closedAt: creditReservations.closedAt,
  metadata: creditReservations.metadata,
  // Raw and table-qualified for `publicIdOf`'s reason (RETURNING renders the
  // table's own columns unqualified).
  clockFrozenTime: sql<Date | null>`(${sql.raw(
    `select tc.frozen_time from customers c join test_clocks tc on tc.id = c.test_clock_id where c.id = "${CR}"."customer_id"`,
  )})`.mapWith(creditReservations.expiresAt),
  createdAt: creditReservations.createdAt,
  updatedAt: creditReservations.updatedAt,
} as const;

/** `null` when the merchant already has a reservation with this `idempotency_key`. */
export async function insertCreditReservation(
  db: DatabaseOrTransaction,
  params: {
    readonly publicId: string;
    readonly merchantId: string;
    readonly customerId: string;
    readonly creditTypeId: string;
    readonly amount: string;
    readonly idempotencyKey: string;
    readonly expiresAt: Date;
    readonly metadata: Record<string, string>;
  },
): Promise<CreditReservationRow | null> {
  const [row] = await db
    .insert(creditReservations)
    .values({ id: uuidv7(), status: 'held', ...params })
    .onConflictDoNothing({
      target: [creditReservations.merchantId, creditReservations.idempotencyKey],
    })
    .returning(CREDIT_RESERVATION_COLUMNS);
  return row ?? null;
}

/** By wire id, inside the merchant; `forUpdate` locks the row for the caller's transaction. */
export async function findCreditReservationForMerchant(
  db: DatabaseOrTransaction,
  publicId: string,
  merchantId: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<CreditReservationRow | null> {
  const query = db
    .select(CREDIT_RESERVATION_COLUMNS)
    .from(creditReservations)
    .where(
      and(eq(creditReservations.publicId, publicId), eq(creditReservations.merchantId, merchantId)),
    );
  const [row] = options.forUpdate ? await query.for('update') : await query;
  return row ?? null;
}

export async function findCreditReservationByKey(
  db: DatabaseOrTransaction,
  merchantId: string,
  idempotencyKey: string,
): Promise<CreditReservationRow | null> {
  const [row] = await db
    .select(CREDIT_RESERVATION_COLUMNS)
    .from(creditReservations)
    .where(
      and(
        eq(creditReservations.merchantId, merchantId),
        eq(creditReservations.idempotencyKey, idempotencyKey),
      ),
    );
  return row ?? null;
}

/** Locks one reservation by its internal id; `null` when it is gone. */
export async function lockCreditReservation(
  db: DatabaseOrTransaction,
  id: string,
): Promise<CreditReservationRow | null> {
  const [row] = await db
    .select(CREDIT_RESERVATION_COLUMNS)
    .from(creditReservations)
    .where(eq(creditReservations.id, id))
    .for('update');
  return row ?? null;
}

/**
 * The status CAS: `held` → `to`, only if the row is still `held`. `null` when
 * it was not (another writer closed it first).
 */
export async function closeCreditReservation(
  db: DatabaseOrTransaction,
  id: string,
  close: {
    /** Default `held`; `expired` only for a lapsed hold settled by a direct debit. */
    readonly from?: 'held' | 'expired';
    readonly to: Exclude<CreditReservationStatus, 'held'>;
    readonly closedAt: Date;
    readonly amountSettled?: string;
  },
): Promise<CreditReservationRow | null> {
  const [row] = await db
    .update(creditReservations)
    .set({
      status: close.to,
      closedAt: close.closedAt,
      ...(close.amountSettled !== undefined ? { amountSettled: close.amountSettled } : {}),
      updatedAt: nowMs,
    })
    .where(and(eq(creditReservations.id, id), eq(creditReservations.status, close.from ?? 'held')))
    .returning(CREDIT_RESERVATION_COLUMNS);
  return row ?? null;
}

/** A held reservation's new `expires_at`, by the same CAS on `held`; `null` when it is not held. */
export async function extendCreditReservationHold(
  db: DatabaseOrTransaction,
  id: string,
  expiresAt: Date,
): Promise<CreditReservationRow | null> {
  const [row] = await db
    .update(creditReservations)
    .set({ expiresAt, updatedAt: nowMs })
    .where(and(eq(creditReservations.id, id), eq(creditReservations.status, 'held')))
    .returning(CREDIT_RESERVATION_COLUMNS);
  return row ?? null;
}

/**
 * The customer's held reservations of one credit type whose hold lapsed by
 * `now`, LOCKED; one another writer holds (a settle in flight) is skipped and
 * stays counted as held, which only errs towards holding.
 */
export async function lockLapsedHeldReservations(
  db: DatabaseOrTransaction,
  params: { readonly customerId: string; readonly creditTypeId: string; readonly now: Date },
): Promise<CreditReservationRow[]> {
  return db
    .select(CREDIT_RESERVATION_COLUMNS)
    .from(creditReservations)
    .where(
      and(
        eq(creditReservations.customerId, params.customerId),
        eq(creditReservations.creditTypeId, params.creditTypeId),
        eq(creditReservations.status, 'held'),
        lte(creditReservations.expiresAt, params.now),
      ),
    )
    .orderBy(asc(creditReservations.id))
    .for('update', { skipLocked: true });
}

/**
 * Held reservations past `expires_at` on their OWN clock — the customer's test
 * clock's frozen time, the database's `now()` otherwise. Ids only: the sweep
 * re-reads each under its lock and closes it by the status CAS.
 */
export async function findLapsedHeldReservations(
  db: DatabaseOrTransaction,
  options: { readonly limit: number; readonly testClockId?: string },
): Promise<string[]> {
  const clockFilter = options.testClockId
    ? sql`and c.test_clock_id = ${options.testClockId}`
    : sql``;
  const rows = await db.execute<{ id: string }>(sql`
    select r.id from ${creditReservations} r
    join ${customers} c on c.id = r.customer_id
    left join ${testClocks} tc on tc.id = c.test_clock_id
    where r.status = 'held'
      and r.expires_at <= coalesce(tc.frozen_time, now())
      ${clockFilter}
    order by r.expires_at
    limit ${options.limit}`);
  return [...rows].map((row) => row.id);
}

export async function listCreditReservations(
  db: DatabaseOrTransaction,
  filters: {
    readonly merchantId: string;
    readonly page: KeysetPage;
    readonly customerId?: string | undefined;
    readonly creditTypeId?: string | undefined;
    readonly status?: CreditReservationStatus | undefined;
    /** The app scope the caller is confined to (ADR 0027 D2); absent or `null`: all. */
    readonly appScope?: AppScope | undefined;
  },
): Promise<{ data: CreditReservationRow[]; hasMore: boolean }> {
  const walk = keyset(creditReservations.id, creditReservations.createdAt, filters.page);
  const rows = await db
    .select(CREDIT_RESERVATION_COLUMNS)
    .from(creditReservations)
    .where(
      and(
        eq(creditReservations.merchantId, filters.merchantId),
        filters.customerId !== undefined
          ? eq(creditReservations.customerId, filters.customerId)
          : undefined,
        filters.creditTypeId !== undefined
          ? eq(creditReservations.creditTypeId, filters.creditTypeId)
          : undefined,
        filters.status !== undefined ? eq(creditReservations.status, filters.status) : undefined,
        creditReservationsInScope(filters.appScope ?? null),
        walk.where,
      ),
    )
    .orderBy(walk.orderBy)
    .limit(walk.limit);
  return walk.finish(rows);
}

// ---- Grants, as spending sees them -----------------------------------------------------

/**
 * Lock the customer's grants of one credit type that are LIVE at `now`
 * (effective, not lapsed, not voided), and the grants `alsoLock` names (the
 * grants of holds this transaction is about to close), all in ONE statement in
 * id order, and answer the live ones' ids.
 *
 * This lock is what makes two reserves never overdraw: every debit of a grant
 * happens under it, so the second reserve waits for the first to commit. It is
 * a statement of its own on purpose — the remainders must be read by a LATER
 * statement ({@link spendableGrants}), whose READ COMMITTED snapshot is taken
 * after the wait and so sees the first reserve's rows; a subquery in this
 * statement would read the snapshot from before it waited.
 */
export async function lockSpendableGrants(
  db: DatabaseOrTransaction,
  params: {
    readonly customerId: string;
    readonly creditTypeId: string;
    readonly now: Date;
    readonly alsoLock?: readonly string[];
  },
): Promise<string[]> {
  const live = and(
    eq(creditGrants.customerId, params.customerId),
    eq(creditGrants.creditTypeId, params.creditTypeId),
    isNull(creditGrants.voidedAt),
    lte(creditGrants.effectiveAt, params.now),
    or(isNull(creditGrants.expiresAt), gt(creditGrants.expiresAt, params.now)),
  );
  // One id-ordered lock for every grant this transaction will write against:
  // a hold's lapsed grant locked later, out of order, could deadlock with a
  // reserve whose clock still saw it live.
  const also = params.alsoLock ?? [];
  const rows = await db
    .select({ id: creditGrants.id, live: sql<boolean>`${live}` })
    .from(creditGrants)
    .where(also.length > 0 ? or(live, inArray(creditGrants.id, [...also])) : live)
    .orderBy(asc(creditGrants.id))
    .for('update');
  return rows.filter((row) => row.live).map((row) => row.id);
}

export interface SpendableGrant {
  readonly id: string;
  /** What is left to reserve: `amount` − voided − settled − held, a canonical integer string. */
  readonly remainder: string;
}

/** Σ `settlement` and `debit` rows of a grant (what was spent from it), as numeric. */
const settledFrom = sql.raw(
  `coalesce((select sum(t.amount::numeric) from credit_balance_transactions t where t.credit_grant_id = g.id and t.type in ('settlement', 'debit')), 0)`,
);

/** Σ `reservation` rows of a grant whose reservation is still `held` (status only: a write's view). */
const heldByStatus = sql.raw(
  `coalesce((select sum(t.amount::numeric) from credit_balance_transactions t join credit_reservations r on r.id = t.credit_reservation_id where t.credit_grant_id = g.id and t.type = 'reservation' and r.status = 'held'), 0)`,
);

/**
 * The remainders of locked grants, in SPENDING order: `priority` (lower
 * first), then earliest `expires_at` (none last), then oldest.
 */
export async function spendableGrants(
  db: DatabaseOrTransaction,
  grantIds: readonly string[],
): Promise<SpendableGrant[]> {
  if (grantIds.length === 0) return [];
  const rows = await db.execute<{ id: string; remainder: string }>(sql`
    select g.id, (g.amount::numeric - g.amount_voided::numeric - ${settledFrom} - ${heldByStatus})::text as remainder
    from ${creditGrants} g
    where g.id in (${sql.join(
      grantIds.map((id) => sql`${id}`),
      sql`, `,
    )})
    order by g.priority asc, g.expires_at asc nulls last, g.created_at asc, g.id asc`);
  return [...rows];
}

// ---- The ledger ----------------------------------------------------------------------

export interface CreditBalanceTransactionRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly customerId: string;
  readonly customerPublicId: string;
  readonly creditTypePublicId: string;
  readonly creditGrantId: string;
  readonly creditGrantPublicId: string;
  readonly creditReservationPublicId: string;
  readonly type: CreditBalanceTransactionType;
  readonly amount: string;
  readonly createdAt: Date;
}

const CBT = 'credit_balance_transactions';
const CREDIT_BALANCE_TRANSACTION_COLUMNS = {
  id: creditBalanceTransactions.id,
  publicId: creditBalanceTransactions.publicId,
  merchantId: creditBalanceTransactions.merchantId,
  livemode: merchantLivemodeOf(creditBalanceTransactions.merchantId),
  customerId: creditBalanceTransactions.customerId,
  customerPublicId: requiredPublicIdOf('customers', CBT, 'customer_id'),
  creditTypePublicId: requiredPublicIdOf('credit_types', CBT, 'credit_type_id'),
  creditGrantId: creditBalanceTransactions.creditGrantId,
  creditGrantPublicId: requiredPublicIdOf('credit_grants', CBT, 'credit_grant_id'),
  creditReservationPublicId: requiredPublicIdOf(
    'credit_reservations',
    CBT,
    'credit_reservation_id',
  ),
  type: sql<CreditBalanceTransactionType>`${creditBalanceTransactions.type}`,
  amount: creditBalanceTransactions.amount,
  createdAt: creditBalanceTransactions.createdAt,
} as const;

export interface LedgerEntry {
  readonly creditGrantId: string;
  readonly type: CreditBalanceTransactionType;
  /** Positive: a zero movement is not written. */
  readonly amount: bigint;
}

/**
 * Append a reservation's movements, one row per (grant, type). Ids are
 * {@link orderedId}s, so a reservation's rows read back in the order they
 * were written — its `reservation` rows in the order it spent the grants.
 */
export async function appendCreditLedger(
  db: DatabaseOrTransaction,
  reservation: CreditReservationRow,
  entries: readonly LedgerEntry[],
): Promise<void> {
  const rows = entries
    .filter((entry) => entry.amount > 0n)
    .map((entry) => {
      return {
        id: orderedId(),
        publicId: newId('crbt'),
        merchantId: reservation.merchantId,
        customerId: reservation.customerId,
        creditTypeId: reservation.creditTypeId,
        creditGrantId: entry.creditGrantId,
        creditReservationId: reservation.id,
        type: entry.type,
        amount: entry.amount.toString(),
      };
    });
  if (rows.length === 0) return;
  // Each row's foreign key takes KEY SHARE on its grant, which waits for a
  // reserve's FOR UPDATE. Taken here first in id order — the order the reserve
  // locks in — so a settle and a reserve wait for each other in one order and
  // never deadlock (rows are written in spending order, not id order).
  const grantIds = [...new Set(rows.map((row) => row.creditGrantId))];
  await db
    .select({ id: creditGrants.id })
    .from(creditGrants)
    .where(inArray(creditGrants.id, grantIds))
    .orderBy(asc(creditGrants.id))
    .for('key share');
  await db.insert(creditBalanceTransactions).values(rows);
}

/** The grants a set of reservations holds from (any status), for {@link lockSpendableGrants}. */
export async function grantsHeldBy(
  db: DatabaseOrTransaction,
  reservationIds: readonly string[],
): Promise<string[]> {
  if (reservationIds.length === 0) return [];
  const rows = await db
    .selectDistinct({ id: creditBalanceTransactions.creditGrantId })
    .from(creditBalanceTransactions)
    .where(
      and(
        inArray(creditBalanceTransactions.creditReservationId, [...reservationIds]),
        eq(creditBalanceTransactions.type, 'reservation'),
      ),
    );
  return rows.map((row) => row.id);
}

/** What a reservation holds from each grant, in the order it took them. */
export async function reservationHolds(
  db: DatabaseOrTransaction,
  reservationId: string,
): Promise<{ creditGrantId: string; amount: bigint }[]> {
  const rows = await db
    .select({
      creditGrantId: creditBalanceTransactions.creditGrantId,
      amount: creditBalanceTransactions.amount,
    })
    .from(creditBalanceTransactions)
    .where(
      and(
        eq(creditBalanceTransactions.creditReservationId, reservationId),
        eq(creditBalanceTransactions.type, 'reservation'),
      ),
    )
    .orderBy(asc(creditBalanceTransactions.id));
  return rows.map((row) => ({ creditGrantId: row.creditGrantId, amount: BigInt(row.amount) }));
}

export async function findCreditBalanceTransactionForMerchant(
  db: DatabaseOrTransaction,
  publicId: string,
  merchantId: string,
): Promise<CreditBalanceTransactionRow | null> {
  const [row] = await db
    .select(CREDIT_BALANCE_TRANSACTION_COLUMNS)
    .from(creditBalanceTransactions)
    .where(
      and(
        eq(creditBalanceTransactions.publicId, publicId),
        eq(creditBalanceTransactions.merchantId, merchantId),
      ),
    );
  return row ?? null;
}

export async function listCreditBalanceTransactions(
  db: DatabaseOrTransaction,
  filters: {
    readonly merchantId: string;
    readonly page: KeysetPage;
    readonly customerId?: string | undefined;
    readonly creditTypeId?: string | undefined;
    readonly creditGrantId?: string | undefined;
    readonly creditReservationId?: string | undefined;
    /** An app scope's predicate (`creditBalanceTransactionsInScope`, ADR 0027 D2). */
    readonly scope?: SQL | undefined;
  },
): Promise<{ data: CreditBalanceTransactionRow[]; hasMore: boolean }> {
  const walk = keyset(
    creditBalanceTransactions.id,
    creditBalanceTransactions.createdAt,
    filters.page,
  );
  const rows = await db
    .select(CREDIT_BALANCE_TRANSACTION_COLUMNS)
    .from(creditBalanceTransactions)
    .where(
      and(
        eq(creditBalanceTransactions.merchantId, filters.merchantId),
        filters.scope,
        filters.customerId !== undefined
          ? eq(creditBalanceTransactions.customerId, filters.customerId)
          : undefined,
        filters.creditTypeId !== undefined
          ? eq(creditBalanceTransactions.creditTypeId, filters.creditTypeId)
          : undefined,
        filters.creditGrantId !== undefined
          ? eq(creditBalanceTransactions.creditGrantId, filters.creditGrantId)
          : undefined,
        filters.creditReservationId !== undefined
          ? eq(creditBalanceTransactions.creditReservationId, filters.creditReservationId)
          : undefined,
        walk.where,
      ),
    )
    .orderBy(walk.orderBy)
    .limit(walk.limit);
  return walk.finish(rows);
}
