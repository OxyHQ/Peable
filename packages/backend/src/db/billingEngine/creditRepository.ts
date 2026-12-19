import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type { CreditGrantCategory, CreditGrantSourceType } from '@peable.to/shared-types';
import { creditGrants, creditGrantVoids, creditTypes, disputes, refunds } from '../schema';
import type { CreditGrantVoidSourceType } from '../schema/valueSets';
import type { DatabaseOrTransaction } from '../postgres';
import { keyset, type KeysetPage } from '../keyset';
import { creditGrantsInScope, creditTypesInScope } from '../appScope';
import type { AppScope } from '../../lib/appScope';
import { merchantLivemodeOf } from '../merchants/merchantLivemode';
import { mergedMetadata, metadataWithinLimit, type MetadataPatch } from '../metadata';
import { nowMs, publicIdOf, requiredPublicIdOf } from './columns';

/**
 * Reads and writes for billing credits (ADR 0027 D6): credit types, credit
 * grants and the balance they add up to. Every lookup by a wire id is scoped
 * to the merchant in the same statement.
 */

// ---- Credit types --------------------------------------------------------------------

export interface CreditTypeRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly lookupKey: string;
  readonly name: string;
  readonly metadata: Record<string, string>;
  /** The app scope that owns it on the Oxy merchant (ADR 0027 D2); never changes. */
  readonly app: string | null;
  readonly createdAt: Date;
}

const CREDIT_TYPE_COLUMNS = {
  id: creditTypes.id,
  publicId: creditTypes.publicId,
  merchantId: creditTypes.merchantId,
  livemode: merchantLivemodeOf(creditTypes.merchantId),
  lookupKey: creditTypes.lookupKey,
  name: creditTypes.name,
  metadata: creditTypes.metadata,
  app: creditTypes.app,
  createdAt: creditTypes.createdAt,
} as const;

/** `lookup_key_taken` when the merchant already has a credit type with that key (ever). */
export async function insertCreditType(
  db: DatabaseOrTransaction,
  params: {
    readonly publicId: string;
    readonly merchantId: string;
    readonly lookupKey: string;
    readonly name: string;
    readonly metadata: Record<string, string>;
    /** The creating caller's app scope; `null` for the merchant's own. */
    readonly app: string | null;
  },
): Promise<CreditTypeRow | 'lookup_key_taken'> {
  const [row] = await db
    .insert(creditTypes)
    .values({ id: uuidv7(), ...params })
    .onConflictDoNothing({ target: [creditTypes.merchantId, creditTypes.lookupKey] })
    .returning(CREDIT_TYPE_COLUMNS);
  return row ?? 'lookup_key_taken';
}

export async function findCreditTypeForMerchant(
  db: DatabaseOrTransaction,
  publicId: string,
  merchantId: string,
): Promise<CreditTypeRow | null> {
  const [row] = await db
    .select(CREDIT_TYPE_COLUMNS)
    .from(creditTypes)
    .where(and(eq(creditTypes.publicId, publicId), eq(creditTypes.merchantId, merchantId)));
  return row ?? null;
}

export async function updateCreditType(
  db: DatabaseOrTransaction,
  id: string,
  patch: { readonly name?: string | undefined; readonly metadata?: MetadataPatch | undefined },
): Promise<CreditTypeRow | 'limit_exceeded'> {
  const where = [eq(creditTypes.id, id)];
  if (patch.metadata) {
    where.push(metadataWithinLimit(mergedMetadata(creditTypes.metadata, patch.metadata)));
  }
  const [row] = await db
    .update(creditTypes)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.metadata ? { metadata: mergedMetadata(creditTypes.metadata, patch.metadata) } : {}),
      updatedAt: nowMs,
    })
    .where(and(...where))
    .returning(CREDIT_TYPE_COLUMNS);
  return row ?? 'limit_exceeded';
}

export async function listCreditTypes(
  db: DatabaseOrTransaction,
  filters: {
    readonly merchantId: string;
    readonly page: KeysetPage;
    readonly lookupKey?: string | undefined;
    /** The app scope the caller is confined to (ADR 0027 D2); absent or `null`: all. */
    readonly appScope?: AppScope | undefined;
  },
): Promise<{ data: CreditTypeRow[]; hasMore: boolean }> {
  const walk = keyset(creditTypes.id, creditTypes.createdAt, filters.page);
  const rows = await db
    .select(CREDIT_TYPE_COLUMNS)
    .from(creditTypes)
    .where(
      and(
        eq(creditTypes.merchantId, filters.merchantId),
        filters.lookupKey !== undefined ? eq(creditTypes.lookupKey, filters.lookupKey) : undefined,
        creditTypesInScope(filters.appScope ?? null),
        walk.where,
      ),
    )
    .orderBy(walk.orderBy)
    .limit(walk.limit);
  return walk.finish(rows);
}

// ---- Credit grants -------------------------------------------------------------------

export interface CreditGrantRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly customerId: string;
  readonly customerPublicId: string;
  readonly creditTypeId: string;
  readonly creditTypePublicId: string;
  readonly amount: string;
  readonly category: CreditGrantCategory;
  readonly effectiveAt: Date;
  readonly expiresAt: Date | null;
  readonly priority: number;
  readonly name: string | null;
  readonly sourceType: CreditGrantSourceType;
  /** The paid line that granted it, and its invoice or session (public ids), per `sourceType`. */
  readonly sourceInvoicePublicId: string | null;
  readonly sourceInvoiceLineItemPublicId: string | null;
  readonly sourceCheckoutSessionPublicId: string | null;
  readonly sourceCheckoutSessionLineItemPublicId: string | null;
  readonly metadata: Record<string, string>;
  readonly voidedAt: Date | null;
  /** What a refund or credit note took back, a canonical integer string (`'0'`: none). */
  readonly amountVoided: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

const CG = 'credit_grants';
const CREDIT_GRANT_COLUMNS = {
  id: creditGrants.id,
  publicId: creditGrants.publicId,
  merchantId: creditGrants.merchantId,
  livemode: merchantLivemodeOf(creditGrants.merchantId),
  customerId: creditGrants.customerId,
  customerPublicId: requiredPublicIdOf('customers', CG, 'customer_id'),
  creditTypeId: creditGrants.creditTypeId,
  creditTypePublicId: requiredPublicIdOf('credit_types', CG, 'credit_type_id'),
  amount: creditGrants.amount,
  category: sql<CreditGrantCategory>`${creditGrants.category}`,
  effectiveAt: creditGrants.effectiveAt,
  expiresAt: creditGrants.expiresAt,
  priority: creditGrants.priority,
  name: creditGrants.name,
  sourceType: sql<CreditGrantSourceType>`${creditGrants.sourceType}`,
  sourceInvoicePublicId: sql<string | null>`(${sql.raw(
    `select i.public_id from invoice_line_items il join invoices i on i.id = il.invoice_id where il.id = "${CG}"."source_invoice_line_item_id"`,
  )})`,
  sourceInvoiceLineItemPublicId: publicIdOf(
    'invoice_line_items',
    CG,
    'source_invoice_line_item_id',
  ),
  sourceCheckoutSessionPublicId: sql<string | null>`(${sql.raw(
    `select cs.public_id from checkout_session_line_items li join checkout_sessions cs on cs.id = li.session_id where li.id = "${CG}"."source_checkout_session_line_item_id"`,
  )})`,
  sourceCheckoutSessionLineItemPublicId: publicIdOf(
    'checkout_session_line_items',
    CG,
    'source_checkout_session_line_item_id',
  ),
  metadata: creditGrants.metadata,
  voidedAt: creditGrants.voidedAt,
  amountVoided: creditGrants.amountVoided,
  createdAt: creditGrants.createdAt,
  updatedAt: creditGrants.updatedAt,
} as const;

export interface NewCreditGrant {
  readonly publicId: string;
  readonly merchantId: string;
  readonly customerId: string;
  readonly creditTypeId: string;
  readonly amount: string;
  readonly category: CreditGrantCategory;
  readonly effectiveAt: Date;
  readonly expiresAt: Date | null;
  readonly priority: number;
  readonly name: string | null;
  readonly sourceType: CreditGrantSourceType;
  readonly metadata: Record<string, string>;
}

export async function insertCreditGrant(
  db: DatabaseOrTransaction,
  params: NewCreditGrant,
): Promise<CreditGrantRow> {
  const [row] = await db
    .insert(creditGrants)
    .values({ id: uuidv7(), ...params })
    .returning(CREDIT_GRANT_COLUMNS);
  if (!row) throw new Error('credit grant insert returned no row');
  return row;
}

/**
 * Insert the grant a paid line makes (ADR 0027 D6): `null` when that line
 * already granted — its source reference is unique, so a retried completion or
 * a replayed payment event grants nothing twice.
 */
export async function insertPaidLineCreditGrant(
  db: DatabaseOrTransaction,
  params: Omit<NewCreditGrant, 'sourceType'> & {
    readonly source:
      | { readonly type: 'invoice_line_item'; readonly lineId: string }
      | { readonly type: 'checkout_session_line_item'; readonly lineId: string };
  },
): Promise<CreditGrantRow | null> {
  const { source, ...fields } = params;
  const [row] = await db
    .insert(creditGrants)
    .values({
      id: uuidv7(),
      ...fields,
      sourceType: source.type,
      ...(source.type === 'invoice_line_item'
        ? { sourceInvoiceLineItemId: source.lineId }
        : { sourceCheckoutSessionLineItemId: source.lineId }),
    })
    .onConflictDoNothing()
    .returning(CREDIT_GRANT_COLUMNS);
  return row ?? null;
}

/** The grants made by these paid lines, LOCKED in id order (the spending lock's order). */
export async function lockGrantsOfPaidLines(
  db: DatabaseOrTransaction,
  source:
    | { readonly type: 'invoice_line_item'; readonly lineIds: readonly string[] }
    | { readonly type: 'checkout_session_line_item'; readonly lineIds: readonly string[] },
): Promise<CreditGrantRow[]> {
  if (source.lineIds.length === 0) return [];
  const column =
    source.type === 'invoice_line_item'
      ? creditGrants.sourceInvoiceLineItemId
      : creditGrants.sourceCheckoutSessionLineItemId;
  return db
    .select(CREDIT_GRANT_COLUMNS)
    .from(creditGrants)
    .where(inArray(column, [...source.lineIds]))
    .orderBy(asc(creditGrants.id))
    .for('update');
}

/**
 * A grant's unconsumed rest, read in a statement AFTER its lock was taken (the
 * spending rule, see `lockSpendableGrants`): `amount` − voided − settled and
 * debited − held by its still-held reservations. A hold counts until its
 * reservation leaves `held`: credits in flight are not unconsumed.
 */
export async function unconsumedOfGrants(
  db: DatabaseOrTransaction,
  grantIds: readonly string[],
): Promise<Map<string, bigint>> {
  const unconsumed = new Map<string, bigint>();
  if (grantIds.length === 0) return unconsumed;
  const rows = await db.execute<{ id: string; rest: string }>(sql`
    select g.id, (g.amount::numeric - g.amount_voided::numeric
      - coalesce((select sum(t.amount::numeric) from credit_balance_transactions t where t.credit_grant_id = g.id and t.type in ('settlement', 'debit')), 0)
      - coalesce((select sum(t.amount::numeric) from credit_balance_transactions t join credit_reservations r on r.id = t.credit_reservation_id where t.credit_grant_id = g.id and t.type = 'reservation' and r.status = 'held'), 0)
    )::text as rest
    from ${creditGrants} g
    where g.id in (${sql.join(
      grantIds.map((id) => sql`${id}`),
      sql`, `,
    )})`);
  for (const row of rows) unconsumed.set(row.id, BigInt(row.rest));
  return unconsumed;
}

/**
 * Take `amountVoided` (the new total) and, when given, `voidedAt`: a date when
 * all of it was paid back, `null` when that is no longer so (paid-back voids only).
 */
export async function setCreditGrantVoided(
  db: DatabaseOrTransaction,
  id: string,
  patch: { readonly amountVoided: bigint; readonly voidedAt?: Date | null | undefined },
): Promise<CreditGrantRow> {
  const [row] = await db
    .update(creditGrants)
    .set({
      amountVoided: patch.amountVoided.toString(),
      ...(patch.voidedAt !== undefined ? { voidedAt: patch.voidedAt } : {}),
      updatedAt: nowMs,
    })
    .where(eq(creditGrants.id, id))
    .returning(CREDIT_GRANT_COLUMNS);
  if (!row) throw new Error('a locked credit grant vanished');
  return row;
}

// ---- What each paid-back source voided (`credit_grant_voids`) ---------------------------------

/** A refund, a credit note or a lost dispute: what paid a buyer back. */
export interface CreditGrantVoidSource {
  readonly type: CreditGrantVoidSourceType;
  /** The refund's, note's or dispute's internal id. */
  readonly id: string;
}

export interface CreditGrantVoidRow {
  readonly id: string;
  readonly creditGrantId: string;
  readonly source: CreditGrantVoidSource;
  readonly amount: bigint;
  readonly voidsGrant: boolean;
  readonly restoredAt: Date | null;
}

/** These grants' void rows, restored ones included. Read under the grants' locks. */
export async function listCreditGrantVoids(
  db: DatabaseOrTransaction,
  grantIds: readonly string[],
): Promise<CreditGrantVoidRow[]> {
  if (grantIds.length === 0) return [];
  const rows = await db
    .select({
      id: creditGrantVoids.id,
      creditGrantId: creditGrantVoids.creditGrantId,
      sourceType: creditGrantVoids.sourceType,
      refundId: creditGrantVoids.refundId,
      creditNoteId: creditGrantVoids.creditNoteId,
      disputeId: creditGrantVoids.disputeId,
      amount: creditGrantVoids.amount,
      voidsGrant: creditGrantVoids.voidsGrant,
      restoredAt: creditGrantVoids.restoredAt,
    })
    .from(creditGrantVoids)
    .where(inArray(creditGrantVoids.creditGrantId, [...grantIds]))
    .orderBy(asc(creditGrantVoids.id));
  return rows.map((row) => {
    const type = row.sourceType as CreditGrantVoidSourceType;
    const id =
      type === 'refund' ? row.refundId : type === 'credit_note' ? row.creditNoteId : row.disputeId;
    if (id === null) throw new Error('a credit grant void without its source');
    return {
      id: row.id,
      creditGrantId: row.creditGrantId,
      source: { type, id },
      amount: BigInt(row.amount),
      voidsGrant: row.voidsGrant,
      restoredAt: row.restoredAt,
    };
  });
}

/** A source's first void row on a grant (the caller holds the grant's lock and read its rows). */
export async function insertCreditGrantVoid(
  db: DatabaseOrTransaction,
  params: {
    readonly creditGrantId: string;
    readonly source: CreditGrantVoidSource;
    readonly amount: bigint;
    readonly voidsGrant: boolean;
  },
): Promise<void> {
  await db.insert(creditGrantVoids).values({
    id: uuidv7(),
    creditGrantId: params.creditGrantId,
    sourceType: params.source.type,
    refundId: params.source.type === 'refund' ? params.source.id : null,
    creditNoteId: params.source.type === 'credit_note' ? params.source.id : null,
    disputeId: params.source.type === 'dispute' ? params.source.id : null,
    amount: params.amount.toString(),
    voidsGrant: params.voidsGrant,
  });
}

/** Move an unrestored void row: its new `amount`, and whether it holds the grant's `voided_at`. */
export async function updateCreditGrantVoid(
  db: DatabaseOrTransaction,
  id: string,
  patch: { readonly amount?: bigint; readonly voidsGrant?: boolean },
): Promise<void> {
  await db
    .update(creditGrantVoids)
    .set({
      ...(patch.amount !== undefined ? { amount: patch.amount.toString() } : {}),
      ...(patch.voidsGrant !== undefined ? { voidsGrant: patch.voidsGrant } : {}),
      updatedAt: nowMs,
    })
    .where(and(eq(creditGrantVoids.id, id), isNull(creditGrantVoids.restoredAt)));
}

/** The money did not go back after all: these rows' amounts return to their grant. */
export async function restoreCreditGrantVoids(
  db: DatabaseOrTransaction,
  ids: readonly string[],
  at: Date,
): Promise<void> {
  if (ids.length === 0) return;
  await db
    .update(creditGrantVoids)
    .set({ restoredAt: at, voidsGrant: false, updatedAt: nowMs })
    .where(and(inArray(creditGrantVoids.id, [...ids]), isNull(creditGrantVoids.restoredAt)));
}

/** By wire id, inside the merchant; `forUpdate` locks the row for the caller's transaction. */
export async function findCreditGrantForMerchant(
  db: DatabaseOrTransaction,
  publicId: string,
  merchantId: string,
  options: { readonly forUpdate?: boolean } = {},
): Promise<CreditGrantRow | null> {
  const query = db
    .select(CREDIT_GRANT_COLUMNS)
    .from(creditGrants)
    .where(and(eq(creditGrants.publicId, publicId), eq(creditGrants.merchantId, merchantId)));
  const [row] = options.forUpdate ? await query.for('update') : await query;
  return row ?? null;
}

/**
 * The fields a grant may change after it exists: its expiry, its void and its
 * metadata. `amount`, `customer`, `credit_type`, `category`, `effective_at` and
 * `priority` never change. `limit_exceeded` when the metadata would pass its cap.
 */
export async function updateCreditGrant(
  db: DatabaseOrTransaction,
  id: string,
  patch: {
    readonly expiresAt?: Date | null | undefined;
    readonly voidedAt?: Date | undefined;
    readonly metadata?: MetadataPatch | undefined;
  },
): Promise<CreditGrantRow | 'limit_exceeded'> {
  const where = [eq(creditGrants.id, id)];
  if (patch.metadata) {
    where.push(metadataWithinLimit(mergedMetadata(creditGrants.metadata, patch.metadata)));
  }
  const [row] = await db
    .update(creditGrants)
    .set({
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      ...(patch.voidedAt !== undefined ? { voidedAt: patch.voidedAt } : {}),
      ...(patch.metadata
        ? { metadata: mergedMetadata(creditGrants.metadata, patch.metadata) }
        : {}),
      updatedAt: nowMs,
    })
    .where(and(...where))
    .returning(CREDIT_GRANT_COLUMNS);
  return row ?? 'limit_exceeded';
}

export async function listCreditGrants(
  db: DatabaseOrTransaction,
  filters: {
    readonly merchantId: string;
    readonly page: KeysetPage;
    readonly customerId?: string | undefined;
    readonly creditTypeId?: string | undefined;
    /** The app scope the caller is confined to (ADR 0027 D2); absent or `null`: all. */
    readonly appScope?: AppScope | undefined;
  },
): Promise<{ data: CreditGrantRow[]; hasMore: boolean }> {
  const walk = keyset(creditGrants.id, creditGrants.createdAt, filters.page);
  const rows = await db
    .select(CREDIT_GRANT_COLUMNS)
    .from(creditGrants)
    .where(
      and(
        eq(creditGrants.merchantId, filters.merchantId),
        filters.customerId !== undefined
          ? eq(creditGrants.customerId, filters.customerId)
          : undefined,
        filters.creditTypeId !== undefined
          ? eq(creditGrants.creditTypeId, filters.creditTypeId)
          : undefined,
        creditGrantsInScope(filters.appScope ?? null),
        walk.where,
      ),
    )
    .orderBy(walk.orderBy)
    .limit(walk.limit);
  return walk.finish(rows);
}

// ---- The balance ---------------------------------------------------------------------

export interface CreditTypeBalance {
  readonly creditTypePublicId: string;
  /** The live grants less what was settled from them and what is held on them. */
  readonly available: string;
  /** The live grants less what was settled from them: `available` plus what is held. */
  readonly ledger: string;
}

/**
 * Per credit type the customer was ever granted (or the one asked for, even
 * with no grant), over the grants LIVE at `now` — effective (`effective_at <=
 * now`), not lapsed (`expires_at` null or after now) and not voided:
 *
 *   ledger    = Σ (amount − voided − settled and debited from it)
 *   available = Σ (amount − voided − settled and debited from it − held on it)
 *
 * where a hold counts while its reservation is `held` AND its `expires_at` is
 * after `now`, so a lapsed hold is back before the sweep records it. A grant
 * that lapsed takes only its unspent remainder with it. Priorities do not
 * enter a sum. `numeric` keeps the sums exact past 2^63.
 *
 * Ordered by the credit type's `lookup_key`.
 */
export async function liveCreditBalances(
  db: DatabaseOrTransaction,
  params: {
    readonly merchantId: string;
    readonly customerId: string;
    readonly creditTypeId?: string | undefined;
    readonly now: Date;
    /** The app scope the caller is confined to (ADR 0027 D2): only its credit types. */
    readonly appScope?: AppScope | undefined;
  },
): Promise<CreditTypeBalance[]> {
  const live = and(
    eq(creditGrants.customerId, params.customerId),
    eq(creditGrants.creditTypeId, creditTypes.id),
    isNull(creditGrants.voidedAt),
    lte(creditGrants.effectiveAt, params.now),
    or(isNull(creditGrants.expiresAt), gt(creditGrants.expiresAt, params.now)),
  );
  // Raw and table-qualified: the outer `credit_grants` row is the grant.
  // What was spent from it, and what a refund or credit note voided from it.
  const settled = sql`(coalesce((select sum(t.amount::numeric) from credit_balance_transactions t where t.credit_grant_id = "credit_grants"."id" and t.type in ('settlement', 'debit')), 0) + "credit_grants"."amount_voided"::numeric)`;
  const held = sql`coalesce((select sum(t.amount::numeric) from credit_balance_transactions t join credit_reservations r on r.id = t.credit_reservation_id where t.credit_grant_id = "credit_grants"."id" and t.type = 'reservation' and r.status = 'held' and r.expires_at > ${params.now.toISOString()}::timestamptz), 0)`;
  const granted = sql`exists (select 1 from ${creditGrants} where ${and(
    eq(creditGrants.customerId, params.customerId),
    eq(creditGrants.creditTypeId, creditTypes.id),
  )})`;
  const rows = await db
    .select({
      creditTypePublicId: creditTypes.publicId,
      ledger: sql<string>`(select coalesce(sum(${creditGrants.amount}::numeric - ${settled}), 0)::text from ${creditGrants} where ${live})`,
      available: sql<string>`(select coalesce(sum(${creditGrants.amount}::numeric - ${settled} - ${held}), 0)::text from ${creditGrants} where ${live})`,
    })
    .from(creditTypes)
    .where(
      and(
        eq(creditTypes.merchantId, params.merchantId),
        params.creditTypeId !== undefined ? eq(creditTypes.id, params.creditTypeId) : granted,
        creditTypesInScope(params.appScope ?? null),
      ),
    )
    .orderBy(asc(creditTypes.lookupKey));
  return rows;
}

/** The merchant's credit type a request names: its id (`crtyp_…`) first, else its `lookup_key`. */
export async function findCreditTypeByRefForMerchant(
  db: DatabaseOrTransaction,
  ref: string,
  merchantId: string,
): Promise<CreditTypeRow | null> {
  const byId = await findCreditTypeForMerchant(db, ref, merchantId);
  if (byId) return byId;
  const [row] = await db
    .select(CREDIT_TYPE_COLUMNS)
    .from(creditTypes)
    .where(and(eq(creditTypes.merchantId, merchantId), eq(creditTypes.lookupKey, ref)));
  return row ?? null;
}

// ---- What a payment gave back (read only) -----------------------------------------------

/**
 * The SUCCEEDED refunds of a payment: what went back to the payer, which is
 * what voids the credits it bought. Read here so no money module reads credits
 * and no credit write touches a money row.
 */
export async function succeededRefundsOf(
  db: DatabaseOrTransaction,
  paymentIntentId: string,
): Promise<{ id: string; externalRef: string | null; amount: bigint }[]> {
  const rows = await db
    .select({ id: refunds.id, externalRef: refunds.externalRef, amount: refunds.amount })
    .from(refunds)
    .where(and(eq(refunds.paymentIntentId, paymentIntentId), eq(refunds.status, 'succeeded')));
  return rows.map((row) => ({ ...row, amount: BigInt(row.amount) }));
}

/**
 * The LOST disputes of a payment: money the network took back from the
 * merchant, which voids the credits it bought like a refund of that amount.
 */
export async function lostDisputesOf(
  db: DatabaseOrTransaction,
  paymentIntentId: string,
): Promise<{ id: string; amount: bigint }[]> {
  const rows = await db
    .select({ id: disputes.id, amount: disputes.amount })
    .from(disputes)
    .where(and(eq(disputes.paymentIntentId, paymentIntentId), eq(disputes.status, 'lost')));
  return rows.map((row) => ({ id: row.id, amount: BigInt(row.amount) }));
}
