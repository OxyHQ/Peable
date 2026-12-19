import { and, asc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type { CreditGrantCategory, CreditGrantSourceType } from '@peable.to/shared-types';
import { creditGrants, creditTypes } from '../schema';
import type { DatabaseOrTransaction } from '../postgres';
import { keyset, type KeysetPage } from '../keyset';
import { creditGrantsInScope, creditTypesInScope } from '../appScope';
import type { AppScope } from '../../lib/appScope';
import { merchantLivemodeOf } from '../merchants/merchantLivemode';
import { mergedMetadata, metadataWithinLimit, type MetadataPatch } from '../metadata';
import { nowMs, requiredPublicIdOf } from './columns';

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
  readonly metadata: Record<string, string>;
  readonly voidedAt: Date | null;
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
  metadata: creditGrants.metadata,
  voidedAt: creditGrants.voidedAt,
  createdAt: creditGrants.createdAt,
  updatedAt: creditGrants.updatedAt,
} as const;

export async function insertCreditGrant(
  db: DatabaseOrTransaction,
  params: {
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
  },
): Promise<CreditGrantRow> {
  const [row] = await db
    .insert(creditGrants)
    .values({ id: uuidv7(), ...params })
    .returning(CREDIT_GRANT_COLUMNS);
  if (!row) throw new Error('credit grant insert returned no row');
  return row;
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
 *   ledger    = Σ (amount − settled and debited from it)
 *   available = Σ (amount − settled and debited from it − held on it)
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
  const settled = sql`coalesce((select sum(t.amount::numeric) from credit_balance_transactions t where t.credit_grant_id = "credit_grants"."id" and t.type in ('settlement', 'debit')), 0)`;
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
