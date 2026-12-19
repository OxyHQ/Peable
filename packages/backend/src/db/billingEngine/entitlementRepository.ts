import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { uuidv7 } from '@oxy.so/db';
import type {
  EntitlementFeatureCombination,
  EntitlementFeatureValueType,
  EntitlementGrantSourceType,
  RecurringInterval,
} from '@peable.to/shared-types';
import {
  customerEntitlementSummaries,
  customers,
  entitlementFeatures,
  entitlementGrants,
  productFeatures,
  testClocks,
} from '../schema';
import type { DatabaseOrTransaction, Transaction } from '../postgres';
import { keyset, type KeysetPage } from '../keyset';
import { featuresInScope } from '../appScope';
import type { AppScope } from '../../lib/appScope';
import { merchantLivemodeOf } from '../merchants/merchantLivemode';
import { mergedMetadata, metadataWithinLimit, type MetadataPatch } from '../metadata';
import { nowMs, requiredPublicIdOf } from './columns';

/** Reads and writes for entitlement features, their product attachments and summaries (ADR 0018 §6). */

export interface FeatureRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly lookupKey: string;
  readonly name: string;
  readonly active: boolean;
  readonly valueType: EntitlementFeatureValueType;
  /** A `quantity` feature's combination; `null` for `boolean`. */
  readonly combination: EntitlementFeatureCombination | null;
  readonly metadata: Record<string, string>;
  readonly createdAt: Date;
}

const FEATURE_COLUMNS = {
  id: entitlementFeatures.id,
  publicId: entitlementFeatures.publicId,
  merchantId: entitlementFeatures.merchantId,
  livemode: merchantLivemodeOf(entitlementFeatures.merchantId),
  lookupKey: entitlementFeatures.lookupKey,
  name: entitlementFeatures.name,
  active: entitlementFeatures.active,
  valueType: sql<EntitlementFeatureValueType>`${entitlementFeatures.valueType}`,
  combination: sql<EntitlementFeatureCombination | null>`${entitlementFeatures.combination}`,
  metadata: entitlementFeatures.metadata,
  createdAt: entitlementFeatures.createdAt,
} as const;

/** `lookup_key_taken` when the merchant already has a feature with that key (ever). */
export async function insertFeature(
  tx: DatabaseOrTransaction,
  params: {
    readonly publicId: string;
    readonly merchantId: string;
    readonly lookupKey: string;
    readonly name: string;
    readonly valueType: EntitlementFeatureValueType;
    readonly combination: EntitlementFeatureCombination | null;
    readonly metadata: Record<string, string>;
  },
): Promise<FeatureRow | 'lookup_key_taken'> {
  const [row] = await tx
    .insert(entitlementFeatures)
    .values({ id: uuidv7(), ...params })
    .onConflictDoNothing()
    .returning(FEATURE_COLUMNS);
  return row ?? 'lookup_key_taken';
}

export async function findFeatureForMerchant(
  db: DatabaseOrTransaction,
  publicId: string,
  merchantId: string,
): Promise<FeatureRow | null> {
  const [row] = await db
    .select(FEATURE_COLUMNS)
    .from(entitlementFeatures)
    .where(
      and(
        eq(entitlementFeatures.publicId, publicId),
        eq(entitlementFeatures.merchantId, merchantId),
      ),
    );
  return row ?? null;
}

/** Lock one of the merchant's features for the rest of the transaction. */
export async function lockFeatureForMerchant(
  tx: Transaction,
  publicId: string,
  merchantId: string,
): Promise<FeatureRow | null> {
  const [row] = await tx
    .select(FEATURE_COLUMNS)
    .from(entitlementFeatures)
    .where(
      and(
        eq(entitlementFeatures.publicId, publicId),
        eq(entitlementFeatures.merchantId, merchantId),
      ),
    )
    .for('update', { of: entitlementFeatures });
  return row ?? null;
}

export async function updateFeature(
  tx: DatabaseOrTransaction,
  id: string,
  patch: {
    readonly name?: string | undefined;
    readonly active?: boolean | undefined;
    readonly metadata?: MetadataPatch | undefined;
  },
): Promise<FeatureRow | 'limit_exceeded'> {
  const where = [eq(entitlementFeatures.id, id)];
  if (patch.metadata) {
    where.push(metadataWithinLimit(mergedMetadata(entitlementFeatures.metadata, patch.metadata)));
  }
  const [row] = await tx
    .update(entitlementFeatures)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.active !== undefined ? { active: patch.active } : {}),
      ...(patch.metadata
        ? { metadata: mergedMetadata(entitlementFeatures.metadata, patch.metadata) }
        : {}),
      updatedAt: nowMs,
    })
    .where(and(...where))
    .returning(FEATURE_COLUMNS);
  return row ?? 'limit_exceeded';
}

export async function listFeatures(
  db: DatabaseOrTransaction,
  filters: {
    readonly merchantId: string;
    readonly page: KeysetPage;
    readonly lookupKey?: string | undefined;
    readonly active?: boolean | undefined;
  },
): Promise<{ data: FeatureRow[]; hasMore: boolean }> {
  const walk = keyset(entitlementFeatures.id, entitlementFeatures.createdAt, filters.page);
  const rows = await db
    .select(FEATURE_COLUMNS)
    .from(entitlementFeatures)
    .where(
      and(
        eq(entitlementFeatures.merchantId, filters.merchantId),
        filters.lookupKey !== undefined
          ? eq(entitlementFeatures.lookupKey, filters.lookupKey)
          : undefined,
        filters.active !== undefined ? eq(entitlementFeatures.active, filters.active) : undefined,
        walk.where,
      ),
    )
    .orderBy(walk.orderBy)
    .limit(walk.limit);
  return walk.finish(rows);
}

export interface ProductFeatureRow {
  readonly id: string;
  readonly publicId: string;
  readonly merchantId: string;
  readonly livemode: boolean;
  readonly productId: string;
  readonly productPublicId: string;
  readonly featureId: string;
  /** What it grants of a `quantity` feature per unit bought; `null` for `boolean`. */
  readonly value: string | null;
  /** How long a one-time purchase grants it; `null`: only while a subscription is active. */
  readonly duration: {
    readonly interval: RecurringInterval;
    readonly intervalCount: number;
  } | null;
  readonly createdAt: Date;
}

const PF = 'product_features';
const PRODUCT_FEATURE_COLUMNS = {
  id: productFeatures.id,
  publicId: productFeatures.publicId,
  merchantId: productFeatures.merchantId,
  livemode: merchantLivemodeOf(productFeatures.merchantId),
  productId: productFeatures.productId,
  productPublicId: requiredPublicIdOf('products', PF, 'product_id'),
  featureId: productFeatures.featureId,
  value: productFeatures.value,
  durationInterval: sql<RecurringInterval | null>`${productFeatures.durationInterval}`,
  durationIntervalCount: productFeatures.durationIntervalCount,
  createdAt: productFeatures.createdAt,
} as const;

function toProductFeatureRow(row: {
  readonly durationInterval: RecurringInterval | null;
  readonly durationIntervalCount: number | null;
  readonly [key: string]: unknown;
}): ProductFeatureRow {
  const { durationInterval, durationIntervalCount, ...rest } = row;
  return {
    ...(rest as Omit<ProductFeatureRow, 'duration'>),
    duration:
      durationInterval !== null && durationIntervalCount !== null
        ? { interval: durationInterval, intervalCount: durationIntervalCount }
        : null,
  };
}

/** `already_attached` when the product already grants the feature. */
export async function attachFeature(
  tx: DatabaseOrTransaction,
  params: {
    readonly publicId: string;
    readonly merchantId: string;
    readonly productId: string;
    readonly featureId: string;
    readonly value: string | null;
    readonly duration: ProductFeatureRow['duration'];
  },
): Promise<ProductFeatureRow | 'already_attached'> {
  const { duration, ...rest } = params;
  const [row] = await tx
    .insert(productFeatures)
    .values({
      id: uuidv7(),
      ...rest,
      durationInterval: duration?.interval ?? null,
      durationIntervalCount: duration?.intervalCount ?? null,
    })
    .onConflictDoNothing()
    .returning(PRODUCT_FEATURE_COLUMNS);
  return row ? toProductFeatureRow(row) : 'already_attached';
}

export async function findProductFeature(
  db: DatabaseOrTransaction,
  publicId: string,
  productId: string,
): Promise<ProductFeatureRow | null> {
  const [row] = await db
    .select(PRODUCT_FEATURE_COLUMNS)
    .from(productFeatures)
    .where(and(eq(productFeatures.publicId, publicId), eq(productFeatures.productId, productId)));
  return row ? toProductFeatureRow(row) : null;
}

export async function detachFeature(tx: DatabaseOrTransaction, id: string): Promise<void> {
  await tx.delete(productFeatures).where(eq(productFeatures.id, id));
}

export async function listProductFeatures(
  db: DatabaseOrTransaction,
  productId: string,
  page: KeysetPage,
): Promise<{ data: ProductFeatureRow[]; hasMore: boolean }> {
  const walk = keyset(productFeatures.id, productFeatures.createdAt, page);
  const rows = await db
    .select(PRODUCT_FEATURE_COLUMNS)
    .from(productFeatures)
    .where(and(eq(productFeatures.productId, productId), walk.where))
    .orderBy(walk.orderBy)
    .limit(walk.limit);
  return walk.finish(rows.map(toProductFeatureRow));
}

/**
 * Everything a product grants, as `[attachment, feature]` public ids in a
 * stable order — what a catalog change proposal digests (ADR 0027 D11).
 */
export async function productGrants(
  db: DatabaseOrTransaction,
  productId: string,
): Promise<[string, string][]> {
  const rows = await db
    .select({
      attachment: productFeatures.publicId,
      feature: entitlementFeatures.publicId,
    })
    .from(productFeatures)
    .innerJoin(entitlementFeatures, eq(entitlementFeatures.id, productFeatures.featureId))
    .where(eq(productFeatures.productId, productId))
    .orderBy(asc(productFeatures.publicId));
  return rows.map((row) => [row.attachment, row.feature]);
}

export async function findFeaturesByIds(
  db: DatabaseOrTransaction,
  ids: readonly string[],
  /** Only the features an app scope sees (ADR 0027 D2); absent or `null`: all. */
  appScope: AppScope = null,
): Promise<FeatureRow[]> {
  if (ids.length === 0) return [];
  return db
    .select(FEATURE_COLUMNS)
    .from(entitlementFeatures)
    .where(and(inArray(entitlementFeatures.id, [...ids]), featuresInScope(appScope)))
    .orderBy(asc(entitlementFeatures.lookupKey));
}

/** One feature a customer holds now, with a `quantity` feature's combined value. */
export interface ActiveFeatureValue {
  readonly featureId: string;
  /** `null` for a `boolean` feature. */
  readonly value: string | null;
}

/**
 * The ACTIVE features a customer holds at `now` (their clock), sorted by lookup
 * key, one row per feature however many sources grant it (ADR 0027 D5):
 *
 * - every product on any of their `trialing`, `active` or `past_due`
 *   subscriptions grants its attached features — a `sum` feature's value
 *   multiplied by the subscription item's quantity, a `max` one's not;
 * - every LIVE grant (`ended_at` null, `starts_at <= now < ends_at`) of a
 *   one-time purchase grants its feature with the value it stored.
 *
 * A `quantity` feature's values combine by its `combination` (`max` or `sum`,
 * as `numeric`: exact); a `boolean` feature's value is `null`. Only the
 * customer's own sources count: nothing is inherited from another account.
 */
export async function activeFeatureValuesForCustomer(
  db: DatabaseOrTransaction,
  customerId: string,
  now: Date,
): Promise<ActiveFeatureValue[]> {
  const at = now.toISOString();
  const rows = await db.execute<{ id: string; value: string | null }>(sql`
    with sources as (
      select pf.feature_id,
        case when f.combination = 'sum' then pf.value::numeric * si.quantity
             else pf.value::numeric end as value
      from product_features pf
      join entitlement_features f on f.id = pf.feature_id
      join prices p on p.product_id = pf.product_id
      join subscription_items si on si.price_id = p.id and si.deleted_at is null
      join subscriptions s on s.id = si.subscription_id
      where s.customer_id = ${customerId}
        and s.status in ('trialing', 'active', 'past_due')
      union all
      select g.feature_id, g.value::numeric
      from ${entitlementGrants} g
      where g.customer_id = ${customerId}
        and g.ended_at is null
        and g.starts_at <= ${at}::timestamptz
        and g.ends_at > ${at}::timestamptz
    )
    select f.id, f.lookup_key,
      case f.combination
        when 'max' then max(sources.value)::text
        when 'sum' then sum(sources.value)::text
      end as value
    from sources
    join entitlement_features f on f.id = sources.feature_id
    where f.active
    group by f.id, f.lookup_key, f.combination
    order by f.lookup_key`);
  return [...rows].map((row) => ({ featureId: row.id, value: row.value }));
}

/**
 * The next instant after `now` at which the customer's answer moves by time
 * alone: the earliest end (or, for a grant not yet started, start) among their
 * unended grants. `null` when nothing is scheduled.
 */
export async function nextEntitlementChangeAt(
  db: DatabaseOrTransaction,
  customerId: string,
  now: Date,
): Promise<Date | null> {
  const nowAt = now.toISOString();
  const [row] = await db.execute<{ at: string | Date | null }>(sql`
    select min(case when g.starts_at > ${nowAt}::timestamptz then g.starts_at else g.ends_at end) as at
    from ${entitlementGrants} g
    where g.customer_id = ${customerId}
      and g.ended_at is null
      and g.ends_at > ${nowAt}::timestamptz`);
  const at = row?.at ?? null;
  return at === null ? null : new Date(at);
}

/** The customers holding a subscription to `productId` — whose summary a feature change moves. */
export async function customersSubscribedToProduct(
  db: DatabaseOrTransaction,
  productId: string,
): Promise<string[]> {
  const rows = await db.execute<{ customer_id: string }>(sql`
    select distinct s.customer_id from subscriptions s
    join subscription_items si on si.subscription_id = s.id and si.deleted_at is null
    join prices p on p.id = si.price_id
    where p.product_id = ${productId} and s.status in ('trialing', 'active', 'past_due')`);
  return [...rows].map((row) => row.customer_id);
}

/** The customers holding a subscription or an unended grant that grants `featureId`. */
export async function customersGrantedFeature(
  db: DatabaseOrTransaction,
  featureId: string,
): Promise<string[]> {
  const rows = await db.execute<{ customer_id: string }>(sql`
    select s.customer_id from subscriptions s
    join subscription_items si on si.subscription_id = s.id and si.deleted_at is null
    join prices p on p.id = si.price_id
    join product_features pf on pf.product_id = p.product_id
    where pf.feature_id = ${featureId}
    union
    select g.customer_id from ${entitlementGrants} g
    where g.feature_id = ${featureId} and g.ended_at is null`);
  return [...rows].map((row) => row.customer_id);
}

/** The stored answer's values: a quantity feature's id → its value; boolean features absent. */
function valuesOf(entries: readonly ActiveFeatureValue[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (const entry of entries) if (entry.value !== null) values[entry.featureId] = entry.value;
  return values;
}

function sameValues(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/**
 * Store the summary; `true` when the answer MOVED (a feature came or went, or
 * a quantity feature's value changed). `nextActionAt` is always stored — the
 * scheduler's next look at this customer — even when the answer did not move.
 * Locks the row, so two transactions publishing the same customer serialize
 * and the second compares against the first's answer.
 */
export async function storeSummaryIfChanged(
  tx: DatabaseOrTransaction,
  customerId: string,
  entries: readonly ActiveFeatureValue[],
  nextActionAt: Date | null,
): Promise<boolean> {
  const [current] = await tx
    .select({
      featureIds: customerEntitlementSummaries.featureIds,
      featureValues: customerEntitlementSummaries.featureValues,
      nextActionAt: customerEntitlementSummaries.nextActionAt,
    })
    .from(customerEntitlementSummaries)
    .where(eq(customerEntitlementSummaries.customerId, customerId))
    .for('update');
  const featureIds = entries.map((entry) => entry.featureId);
  const featureValues = valuesOf(entries);
  const moved = current
    ? JSON.stringify(current.featureIds) !== JSON.stringify(featureIds) ||
      !sameValues(current.featureValues, featureValues)
    : featureIds.length > 0;
  const rescheduled =
    (current?.nextActionAt?.getTime() ?? null) !== (nextActionAt?.getTime() ?? null);
  if (!moved && !rescheduled) return false;
  if (!current && featureIds.length === 0 && nextActionAt === null) return false;
  await tx
    .insert(customerEntitlementSummaries)
    .values({ customerId, featureIds, featureValues, nextActionAt })
    .onConflictDoUpdate({
      target: customerEntitlementSummaries.customerId,
      set: moved ? { featureIds, featureValues, nextActionAt, updatedAt: nowMs } : { nextActionAt },
    });
  return moved;
}

// ---- Grants (ADR 0027 D5) ---------------------------------------------------------------

/**
 * What one paid line of a one-time price grants for a duration: one entry per
 * feature its product grants WITH a `duration`. `quantity` is the line's.
 */
export interface GrantableLine {
  readonly lineId: string;
  readonly quantity: number;
  readonly featureId: string;
  readonly combination: EntitlementFeatureCombination | null;
  readonly value: string | null;
  readonly interval: RecurringInterval;
  readonly intervalCount: number;
}

interface GrantableRow {
  readonly line_id: string;
  readonly quantity: number;
  readonly feature_id: string;
  readonly combination: EntitlementFeatureCombination | null;
  readonly value: string | null;
  readonly duration_interval: RecurringInterval;
  readonly duration_interval_count: number;
  readonly [key: string]: unknown;
}

function toGrantable(row: GrantableRow): GrantableLine {
  return {
    lineId: row.line_id,
    quantity: Number(row.quantity),
    featureId: row.feature_id,
    combination: row.combination,
    value: row.value,
    interval: row.duration_interval,
    intervalCount: Number(row.duration_interval_count),
  };
}

/** A payment-mode Checkout Session's lines whose product grants a feature for a duration. */
export async function grantableCheckoutLines(
  db: DatabaseOrTransaction,
  sessionId: string,
): Promise<GrantableLine[]> {
  const rows = await db.execute<GrantableRow>(sql`
    select li.id as line_id, li.quantity, pf.feature_id, f.combination, pf.value,
      pf.duration_interval, pf.duration_interval_count
    from checkout_session_line_items li
    join product_features pf on pf.product_id = li.product_id
    join entitlement_features f on f.id = pf.feature_id
    where li.session_id = ${sessionId} and pf.duration_interval is not null
    order by li.position, pf.id`);
  return [...rows].map(toGrantable);
}

/** A paid invoice's lines of ONE-TIME prices whose product grants a feature for a duration. */
export async function grantableInvoiceLines(
  db: DatabaseOrTransaction,
  invoiceId: string,
): Promise<GrantableLine[]> {
  const rows = await db.execute<GrantableRow>(sql`
    select il.id as line_id, coalesce(il.quantity, 1) as quantity, pf.feature_id,
      f.combination, pf.value, pf.duration_interval, pf.duration_interval_count
    from invoice_line_items il
    join prices p on p.id = il.price_id
    join product_features pf on pf.product_id = p.product_id
    join entitlement_features f on f.id = pf.feature_id
    where il.invoice_id = ${invoiceId}
      and p.type = 'one_time'
      and pf.duration_interval is not null
    order by il.id, pf.id`);
  return [...rows].map(toGrantable);
}

/**
 * Insert grants, idempotent per source line and feature (`ON CONFLICT DO
 * NOTHING`): a purchase completed twice grants once. Answers how many were new.
 */
export async function insertEntitlementGrants(
  tx: DatabaseOrTransaction,
  grants: readonly {
    readonly merchantId: string;
    readonly customerId: string;
    readonly featureId: string;
    readonly sourceType: EntitlementGrantSourceType;
    readonly lineId: string;
    readonly value: string | null;
    readonly startsAt: Date;
    readonly endsAt: Date;
  }[],
): Promise<number> {
  if (grants.length === 0) return 0;
  const inserted = await tx
    .insert(entitlementGrants)
    .values(
      grants.map(({ lineId, ...grant }) => ({
        id: uuidv7(),
        ...grant,
        checkoutSessionLineItemId:
          grant.sourceType === 'checkout_session_line_item' ? lineId : null,
        invoiceLineItemId: grant.sourceType === 'invoice_line_item' ? lineId : null,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: entitlementGrants.id });
  return inserted.length;
}

/**
 * End the unexpired grants of a purchase — a Checkout Session's lines or an
 * invoice's — at `endedAt` (a refund that ended it). Answers the customers
 * whose grants ended, whose summary moves.
 */
export async function endEntitlementGrantsOfPurchase(
  tx: DatabaseOrTransaction,
  purchase: { readonly checkoutSessionId: string } | { readonly invoiceId: string },
  endedAt: Date,
): Promise<string[]> {
  const lines =
    'checkoutSessionId' in purchase
      ? sql`${entitlementGrants.checkoutSessionLineItemId} in (select id from checkout_session_line_items where session_id = ${purchase.checkoutSessionId})`
      : sql`${entitlementGrants.invoiceLineItemId} in (select id from invoice_line_items where invoice_id = ${purchase.invoiceId})`;
  const ended = await tx
    .update(entitlementGrants)
    .set({ endedAt })
    .where(
      and(
        lines,
        sql`${entitlementGrants.endedAt} is null`,
        sql`${entitlementGrants.endsAt} > ${endedAt.toISOString()}::timestamptz`,
      ),
    )
    .returning({ customerId: entitlementGrants.customerId });
  return [...new Set(ended.map((row) => row.customerId))];
}

/**
 * Customers whose summary is due a refresh by time (`next_action_at` passed on
 * the customer's own clock: a test clock's frozen time, else `now()`), with
 * their merchant — the scheduler's claim. No lease: a refresh is idempotent
 * and row-locked, and it always moves `next_action_at` forward.
 */
export async function findDueEntitlementSummaries(
  db: DatabaseOrTransaction,
  options: { readonly limit: number; readonly testClockId?: string },
): Promise<{ customerId: string; merchantId: string }[]> {
  const clockFilter = options.testClockId
    ? sql`and c.test_clock_id = ${options.testClockId}`
    : sql``;
  const rows = await db.execute<{ customer_id: string; merchant_id: string }>(sql`
    select s.customer_id, c.merchant_id from ${customerEntitlementSummaries} s
    join ${customers} c on c.id = s.customer_id
    left join ${testClocks} tc on tc.id = c.test_clock_id
    where s.next_action_at is not null
      and s.next_action_at <= coalesce(tc.frozen_time, now())
      ${clockFilter}
    order by s.next_action_at
    limit ${options.limit}`);
  return [...rows].map((row) => ({ customerId: row.customer_id, merchantId: row.merchant_id }));
}
