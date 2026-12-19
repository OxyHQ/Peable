import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type { CatalogChangeKind, CatalogChangeStatus } from '@peable.to/shared-types';
import { catalogChangeProposals } from '../schema';
import type { DatabaseOrTransaction, Transaction } from '../postgres';
import { keyset, type KeysetPage } from '../keyset';
import { merchantLivemodeOf } from '../merchants/merchantLivemode';
import { nowMs } from '../billingEngine/columns';

/**
 * Reads and writes of `catalog_change_proposals` (ADR 0027 D11). The status
 * moves only here, and only out of `pending` — each write is a
 * compare-and-swap on `status = 'pending'`, so a proposal is decided once.
 * `services/catalog/catalogReview.ts` is the one caller that writes.
 */

export interface CatalogChangeProposalRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly kind: CatalogChangeKind;
  readonly target: string | null;
  readonly request: Record<string, unknown>;
  readonly basisDigest: string;
  readonly status: CatalogChangeStatus;
  readonly proposedBy: string;
  readonly decidedBy: string | null;
  readonly decidedAt: Date | null;
  readonly result: string | null;
  readonly expiresAt: Date;
  readonly createdAt: Date;
}

const t = catalogChangeProposals;

const COLUMNS = {
  id: t.id,
  publicId: t.publicId,
  merchantId: t.merchantId,
  livemode: merchantLivemodeOf(t.merchantId),
  kind: t.kind,
  target: t.target,
  request: t.request,
  basisDigest: t.basisDigest,
  status: t.status,
  proposedBy: t.proposedBy,
  decidedBy: t.decidedBy,
  decidedAt: t.decidedAt,
  result: t.result,
  expiresAt: t.expiresAt,
  createdAt: t.createdAt,
} as const;

export interface InsertCatalogChangeProposal {
  readonly publicId: string;
  readonly merchantId: string;
  readonly kind: CatalogChangeKind;
  readonly target: string | null;
  readonly request: Record<string, unknown>;
  readonly basisDigest: string;
  readonly proposedBy: string;
  /** How long it waits for a decision. */
  readonly ttlSeconds: number;
}

export async function insertCatalogChangeProposal(
  tx: Transaction,
  params: InsertCatalogChangeProposal,
): Promise<CatalogChangeProposalRow> {
  const { ttlSeconds, ...values } = params;
  const [row] = await tx
    .insert(t)
    .values({
      id: uuidv7(),
      ...values,
      expiresAt: sql`${nowMs} + make_interval(secs => ${ttlSeconds})`,
    })
    .returning(COLUMNS);
  if (!row) throw new Error('catalog change proposal insert returned nothing');
  return row;
}

export async function findCatalogChangeProposal(
  db: DatabaseOrTransaction,
  publicId: string,
  merchantId: string,
): Promise<CatalogChangeProposalRow | null> {
  const [row] = await db
    .select(COLUMNS)
    .from(t)
    .where(and(eq(t.publicId, publicId), eq(t.merchantId, merchantId)));
  return row ?? null;
}

/** Lock one of the merchant's proposals for the rest of the transaction. */
export async function lockCatalogChangeProposal(
  tx: Transaction,
  publicId: string,
  merchantId: string,
): Promise<CatalogChangeProposalRow | null> {
  const [row] = await tx
    .select(COLUMNS)
    .from(t)
    .where(and(eq(t.publicId, publicId), eq(t.merchantId, merchantId)))
    .for('update', { of: t });
  return row ?? null;
}

/** Whether the database's clock has passed the proposal's `expires_at`. */
export async function catalogChangeProposalIsDue(tx: Transaction, id: string): Promise<boolean> {
  const [row] = await tx
    .select({ due: sql<boolean>`${t.expiresAt} <= now()` })
    .from(t)
    .where(eq(t.id, id));
  return row?.due ?? false;
}

export type CatalogChangeDecision =
  | { readonly status: 'approved'; readonly decidedBy: string; readonly result: string | null }
  | { readonly status: 'rejected'; readonly decidedBy: string }
  | { readonly status: 'expired' };

/**
 * Move a PENDING proposal to its decision. `null` when it was no longer
 * pending: the compare half of the swap.
 */
export async function decideCatalogChangeProposal(
  tx: Transaction,
  id: string,
  decision: CatalogChangeDecision,
): Promise<CatalogChangeProposalRow | null> {
  const [row] = await tx
    .update(t)
    .set({
      status: decision.status,
      decidedAt: nowMs,
      decidedBy: decision.status === 'expired' ? null : decision.decidedBy,
      result: decision.status === 'approved' ? decision.result : null,
      updatedAt: nowMs,
    })
    .where(and(eq(t.id, id), eq(t.status, 'pending')))
    .returning(COLUMNS);
  return row ?? null;
}

/** At most this many due proposals are expired by one read. */
const EXPIRE_BATCH = 100;

/**
 * Expire the merchant's pending proposals whose time ran out — one statement,
 * `skip locked` so a proposal being decided right now is left to its decider.
 * Answers the rows it moved, for their events.
 */
export async function expireDueCatalogChangeProposals(
  tx: Transaction,
  merchantId: string,
): Promise<CatalogChangeProposalRow[]> {
  const due = tx
    .select({ id: t.id })
    .from(t)
    .where(and(eq(t.merchantId, merchantId), eq(t.status, 'pending'), lte(t.expiresAt, nowMs)))
    .limit(EXPIRE_BATCH)
    .for('update', { skipLocked: true });
  return tx
    .update(t)
    .set({ status: 'expired', decidedAt: nowMs, updatedAt: nowMs })
    .where(and(inArray(t.id, due), eq(t.status, 'pending')))
    .returning(COLUMNS);
}

export interface CatalogChangeProposalFilters {
  readonly merchantId: string;
  readonly page: KeysetPage;
  readonly status?: CatalogChangeStatus | undefined;
  readonly target?: string | undefined;
}

/** One page of a merchant's proposals, newest first. */
export async function listCatalogChangeProposals(
  db: DatabaseOrTransaction,
  filters: CatalogChangeProposalFilters,
): Promise<{ data: CatalogChangeProposalRow[]; hasMore: boolean }> {
  const walk = keyset(t.id, t.createdAt, filters.page);
  const rows = await db
    .select(COLUMNS)
    .from(t)
    .where(
      and(
        eq(t.merchantId, filters.merchantId),
        filters.status === undefined ? undefined : eq(t.status, filters.status),
        filters.target === undefined ? undefined : eq(t.target, filters.target),
        walk.where,
      ),
    )
    .orderBy(walk.orderBy)
    .limit(walk.limit);
  return walk.finish(rows);
}
