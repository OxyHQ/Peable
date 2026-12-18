import { and, asc, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type { CreditGrantCategory, CreditGrantSourceType } from '@peable.to/shared-types';
import { creditGrants, creditTypes } from '../schema';
import type { DatabaseOrTransaction } from '../postgres';
import { keyset, type KeysetPage } from '../keyset';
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
  /** The sum of the live grants' amounts: a canonical base-unit string. */
  readonly live: string;
}

/**
 * Per credit type the customer was ever granted (or the one asked for, even
 * with no grant), the sum of the grants LIVE at `now`: effective (`effective_at
 * <= now`), not lapsed (`expires_at` null or after now) and not voided.
 * Priorities do not enter a sum. `numeric` keeps the sum exact past 2^63.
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
  },
): Promise<CreditTypeBalance[]> {
  const live = and(
    eq(creditGrants.customerId, params.customerId),
    eq(creditGrants.creditTypeId, creditTypes.id),
    isNull(creditGrants.voidedAt),
    lte(creditGrants.effectiveAt, params.now),
    or(isNull(creditGrants.expiresAt), gt(creditGrants.expiresAt, params.now)),
  );
  const granted = sql`exists (select 1 from ${creditGrants} where ${and(
    eq(creditGrants.customerId, params.customerId),
    eq(creditGrants.creditTypeId, creditTypes.id),
  )})`;
  const rows = await db
    .select({
      creditTypePublicId: creditTypes.publicId,
      live: sql<string>`(select coalesce(sum(${creditGrants.amount}::numeric), 0)::text from ${creditGrants} where ${live})`,
    })
    .from(creditTypes)
    .where(
      and(
        eq(creditTypes.merchantId, params.merchantId),
        params.creditTypeId !== undefined ? eq(creditTypes.id, params.creditTypeId) : granted,
      ),
    )
    .orderBy(asc(creditTypes.lookupKey));
  return rows;
}
