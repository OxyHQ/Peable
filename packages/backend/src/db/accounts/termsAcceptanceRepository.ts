/**
 * Reads and writes for `account_terms_acceptances` — the evidence that an
 * account holder accepted the Peable Merchant Terms, the Peable Privacy Notice
 * and Stripe's Connected Account Agreement (ADR 0015 §1).
 *
 * Insert-only. A second acceptance of the same version is the same evidence
 * and keeps the first row; a newer version is a new row.
 */
import { type SQL, and, desc, eq, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { accountTermsAcceptances } from '../schema';
import type { TermsAcceptanceSource } from '../schema/valueSets';
import type { DatabaseOrTransaction } from '../postgres';

/** What an account row carries of its latest acceptance. */
export interface TosAcceptanceSummary {
  /** Unix seconds. */
  readonly date: number;
  readonly termsVersion: string;
}

/**
 * The account's latest acceptance, read in the account row's own statement so
 * every account read (and every `RETURNING`) carries it.
 */
export function latestTosAcceptanceOf(
  connectedAccountId: AnyPgColumn,
): SQL<TosAcceptanceSummary | null> {
  return sql<TosAcceptanceSummary | null>`(select json_build_object('date', floor(extract(epoch from ${accountTermsAcceptances.acceptedAt}))::bigint, 'termsVersion', ${accountTermsAcceptances.termsVersion}) from ${accountTermsAcceptances} where ${accountTermsAcceptances.connectedAccountId} = ${connectedAccountId} order by ${accountTermsAcceptances.acceptedAt} desc, ${accountTermsAcceptances.id} desc limit 1)`;
}

export interface RecordTermsAcceptanceParams {
  readonly merchantId: string;
  readonly connectedAccountId: string;
  readonly providerAccountId: string;
  readonly termsVersion: string;
  readonly acceptedAt: Date;
  readonly ipHash: string | null;
  readonly userAgent: string | null;
  readonly acceptedByOxyUserId: string | null;
  readonly source: TermsAcceptanceSource;
}

export interface TermsAcceptanceRow extends RecordTermsAcceptanceParams {
  readonly id: string;
  readonly createdAt: Date;
}

/**
 * Record an acceptance. An acceptance of a version this account already
 * accepted keeps the first record and answers it.
 */
export async function recordTermsAcceptance(
  db: DatabaseOrTransaction,
  params: RecordTermsAcceptanceParams,
): Promise<{ row: TermsAcceptanceRow; created: boolean }> {
  const [inserted] = await db
    .insert(accountTermsAcceptances)
    .values({ ...params })
    .onConflictDoNothing({
      target: [accountTermsAcceptances.connectedAccountId, accountTermsAcceptances.termsVersion],
    })
    .returning();
  if (inserted) return { row: inserted as TermsAcceptanceRow, created: true };
  const [existing] = await db
    .select()
    .from(accountTermsAcceptances)
    .where(
      and(
        eq(accountTermsAcceptances.connectedAccountId, params.connectedAccountId),
        eq(accountTermsAcceptances.termsVersion, params.termsVersion),
      ),
    );
  if (!existing) {
    throw new Error(`terms acceptance for ${params.connectedAccountId} neither inserted nor found`);
  }
  return { row: existing as TermsAcceptanceRow, created: false };
}

/** Every acceptance of one account, newest first. */
export async function listTermsAcceptances(
  db: DatabaseOrTransaction,
  connectedAccountId: string,
): Promise<TermsAcceptanceRow[]> {
  const rows = await db
    .select()
    .from(accountTermsAcceptances)
    .where(eq(accountTermsAcceptances.connectedAccountId, connectedAccountId))
    .orderBy(desc(accountTermsAcceptances.acceptedAt), desc(accountTermsAcceptances.id));
  return rows as TermsAcceptanceRow[];
}
