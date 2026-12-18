/**
 * The one-time backfill of `customers.oxy_account_id` (ADR 0027 D4, phase 0).
 *
 * Before the column existed, oxy-api bound a customer to an Oxy account by
 * writing `metadata.oxy_account_id` on the customers it creates on its own
 * first-party merchant (OxyHQ/oxy `peableBillingCustomer.service.ts`). That
 * value was written by a VERIFIED first-party workload, which is why it may be
 * trusted here and nowhere else: only customers of a `first_party` merchant are
 * candidates, never a third party's metadata.
 *
 * A row is bound only when it is unambiguous: a live customer, unbound, whose
 * metadata names an account that no other live customer of the same merchant
 * names or already holds. Everything else is reported and left as it is.
 *
 * The plan is read-only. Applying writes each binding with a compare-and-swap
 * (`oxy_account_id is null`, still live) and its `customer.updated` event in one
 * transaction per row, so a rerun is a no-op and a concurrent create is never
 * overwritten.
 */
import { and, eq, isNull, sql } from 'drizzle-orm';
import { CUSTOMER_COLUMNS, type CustomerRow } from '../../db/customers/customerRepository';
import type { Database, DatabaseOrTransaction } from '../../db/postgres';
import { customers, merchants } from '../../db/schema';
import { isUniqueViolation } from '@oxy.so/db';
import { toCustomerDTO } from '../../lib/serialize';
import { recordCustomerObjectEvent } from '../intentTransition';

/** The metadata key oxy-api wrote before ADR 0027 D4. */
export const LEGACY_OXY_ACCOUNT_METADATA_KEY = 'oxy_account_id';

const OXY_ACCOUNT_MAX_LENGTH = 128;

export interface BackfillCandidate {
  readonly customerId: string;
  readonly customerPublicId: string;
  readonly merchantId: string;
  readonly oxyAccountId: string;
}

export interface MerchantBackfillPlan {
  readonly merchantPublicId: string;
  readonly livemode: boolean;
  /** Bound when applied. */
  readonly bind: readonly BackfillCandidate[];
  /** `cus_…` whose metadata names an account another live customer of the merchant also names. */
  readonly ambiguous: readonly string[];
  /** `cus_…` whose metadata names an account another live customer already holds. */
  readonly alreadyHeld: readonly string[];
  /** `cus_…` whose metadata value cannot be an account id (empty or too long). */
  readonly invalid: readonly string[];
}

export interface BackfillPlan {
  readonly merchants: readonly MerchantBackfillPlan[];
}

/**
 * What applying would do, per first-party merchant. Read-only. Customer ids
 * are reported; Oxy account ids never are (the report is for people to read).
 */
export async function planOxyAccountBackfill(db: DatabaseOrTransaction): Promise<BackfillPlan> {
  const metadataAccount = sql<string>`${customers.metadata} ->> ${LEGACY_OXY_ACCOUNT_METADATA_KEY}`;
  const rows = await db
    .select({
      customerId: customers.id,
      customerPublicId: customers.publicId,
      merchantId: customers.merchantId,
      merchantPublicId: merchants.publicId,
      livemode: merchants.livemode,
      oxyAccountId: customers.oxyAccountId,
      metadataAccount,
    })
    .from(customers)
    .innerJoin(merchants, eq(merchants.id, customers.merchantId))
    .where(and(eq(merchants.firstParty, true), isNull(customers.deletedAt)))
    .orderBy(customers.merchantId, customers.createdAt, customers.id);

  const byMerchant = new Map<string, typeof rows>();
  for (const row of rows) {
    const list = byMerchant.get(row.merchantId) ?? [];
    list.push(row);
    byMerchant.set(row.merchantId, list);
  }

  const plans: MerchantBackfillPlan[] = [];
  for (const list of byMerchant.values()) {
    const first = list[0];
    if (!first) continue;
    const held = new Set(list.flatMap((row) => (row.oxyAccountId ? [row.oxyAccountId] : [])));
    const named = new Map<string, number>();
    for (const row of list) {
      if (row.oxyAccountId === null && row.metadataAccount) {
        named.set(row.metadataAccount, (named.get(row.metadataAccount) ?? 0) + 1);
      }
    }
    const bind: BackfillCandidate[] = [];
    const ambiguous: string[] = [];
    const alreadyHeld: string[] = [];
    const invalid: string[] = [];
    for (const row of list) {
      if (row.oxyAccountId !== null || row.metadataAccount === null) continue;
      const account = row.metadataAccount;
      if (account.length === 0 || account.length > OXY_ACCOUNT_MAX_LENGTH) {
        invalid.push(row.customerPublicId);
      } else if (held.has(account)) {
        alreadyHeld.push(row.customerPublicId);
      } else if ((named.get(account) ?? 0) > 1) {
        ambiguous.push(row.customerPublicId);
      } else {
        bind.push({
          customerId: row.customerId,
          customerPublicId: row.customerPublicId,
          merchantId: row.merchantId,
          oxyAccountId: account,
        });
      }
    }
    if (bind.length + ambiguous.length + alreadyHeld.length + invalid.length === 0) continue;
    plans.push({
      merchantPublicId: first.merchantPublicId,
      livemode: first.livemode,
      bind,
      ambiguous,
      alreadyHeld,
      invalid,
    });
  }
  return { merchants: plans };
}

export interface BackfillOutcome {
  readonly bound: number;
  /** The row moved since the plan (bound, deleted, or its account taken meanwhile). */
  readonly skipped: readonly string[];
}

/** Apply a plan: one CAS update and its `customer.updated` event per row, each in its own transaction. */
export async function applyOxyAccountBackfill(
  db: Database,
  plan: BackfillPlan,
): Promise<BackfillOutcome> {
  let bound = 0;
  const skipped: string[] = [];
  for (const merchant of plan.merchants) {
    for (const candidate of merchant.bind) {
      try {
        const row = await db.transaction(async (tx) => {
          const [updated] = await tx
            .update(customers)
            .set({ oxyAccountId: candidate.oxyAccountId })
            .where(
              and(
                eq(customers.id, candidate.customerId),
                isNull(customers.oxyAccountId),
                isNull(customers.deletedAt),
                sql`${customers.metadata} ->> ${LEGACY_OXY_ACCOUNT_METADATA_KEY} = ${candidate.oxyAccountId}`,
              ),
            )
            .returning(CUSTOMER_COLUMNS);
          if (!updated) return null;
          await recordCustomerObjectEvent(
            tx,
            candidate.merchantId,
            'customer.updated',
            toCustomerDTO(updated as CustomerRow),
          );
          return updated;
        });
        if (row) bound += 1;
        else skipped.push(candidate.customerPublicId);
      } catch (error) {
        if (isUniqueViolation(error, 'customers_merchant_id_oxy_account_id_key')) {
          skipped.push(candidate.customerPublicId);
          continue;
        }
        throw error;
      }
    }
  }
  return { bound, skipped };
}

/** The plan as people read it: counts and `cus_…` ids, never an Oxy account id. */
export function describeBackfillPlan(plan: BackfillPlan): unknown {
  return plan.merchants.map((merchant) => ({
    merchant: merchant.merchantPublicId,
    livemode: merchant.livemode,
    bind: merchant.bind.length,
    ambiguous: merchant.ambiguous,
    already_held: merchant.alreadyHeld,
    invalid: merchant.invalid,
  }));
}
