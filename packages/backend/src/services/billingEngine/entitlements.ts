/**
 * Entitlements (ADR 0018 §6, ADR 0027 D5): the authoritative access answer an
 * app asks.
 *
 * A feature (`feat_…`, a `lookup_key` such as `mention_plus`) is attached to
 * products; a customer is entitled to it while ANY product granting it is on a
 * `trialing`, `active` or `past_due` subscription of theirs. "Mention Plus is
 * granted by the Plus product AND by Oxy One" is two attachments of one
 * feature, and a customer holding both still has ONE entitlement — so buying
 * One never requires buying Plus again, and cancelling one of the two keeps
 * access while the other stands.
 *
 * ## Values (ADR 0027 D5.1)
 *
 * A feature is `boolean` (held or not) or `quantity` with a `combination`,
 * both fixed at creation. Each attachment of a quantity feature carries a
 * `value`; the entitlement's value combines the customer's sources: `max`
 * takes the largest (a storage limit), `sum` adds them, each multiplied by its
 * subscription item's (or purchased line's) quantity (seats). `max` ignores
 * quantity: two storage plans are not double the storage.
 *
 * ## Time-boxed grants (ADR 0027 D5.2)
 *
 * An attachment may carry a `duration`. When a ONE-TIME price of its product
 * is paid — a payment-mode Checkout Session that is paid (or needs no
 * payment), or a paid invoice's line of a one-time price — the customer
 * holds the feature from the paid time until that time plus the duration, on
 * their own clock (`engineNow`): an `entitlement_grants` row, one per source
 * line and feature, so completing the same purchase twice grants once. A
 * refund that returns the whole payment ends the purchase's grants in the
 * refund's transaction. The scheduler refreshes a summary when a grant runs
 * out (`next_action_at` on `customer_entitlement_summaries`, no job table).
 *
 * ## Only the paying account benefits (ADR 0027 D5.3)
 *
 * Every source is the customer's own subscription or purchase. Nothing is
 * inherited from a parent account, a family or an organization; a `sum`
 * feature counts seats only as the quantity bought.
 *
 * `entitlements.active_entitlement_summary.updated` is recorded in the
 * transaction of whatever moved the answer (a subscription status, its items,
 * an attachment, a grant, a refund, an expiry), and only when a feature came or
 * went or a quantity feature's value changed.
 */
import { createHash } from 'node:crypto';
import type {
  ActiveEntitlement,
  ActiveEntitlementSummary,
  EntitlementFeature,
  EntitlementFeatureCombination,
  EntitlementFeatureValueType,
  ProductFeature,
  RecurringInterval,
} from '@peable.to/shared-types';
import { RECURRING_INTERVAL_COUNT_MAX } from '@peable.to/contracts/vocabulary';
import { findMerchantById } from '../../db/merchants/merchantRepository';
import {
  type ActiveFeatureValue,
  activeFeatureValuesForCustomer,
  attachFeature,
  customersGrantedFeature,
  customersSubscribedToProduct,
  detachFeature,
  endEntitlementGrantsOfPurchase,
  findDueEntitlementSummaries,
  findFeatureForMerchant,
  findFeaturesByIds,
  findProductFeature,
  type GrantableLine,
  grantableCheckoutLines,
  grantableInvoiceLines,
  insertEntitlementGrants,
  insertFeature,
  nextEntitlementChangeAt,
  storeSummaryIfChanged,
  updateFeature,
  type FeatureRow,
  type ProductFeatureRow,
} from '../../db/billingEngine/entitlementRepository';
import {
  findInvoiceByPaymentIntent,
  type InvoiceRow,
} from '../../db/billingEngine/invoiceRepository';
import { findProductForMerchant } from '../../db/catalog/productRepository';
import {
  type CheckoutSessionRow,
  findSessionByIntentId,
} from '../../db/payments/checkoutSessionRepository';
import { customers } from '../../db/schema';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import type { MetadataPatch } from '../../db/metadata';
import { type DatabaseOrTransaction, getDb, type Transaction } from '../../db/postgres';
import type { AppScope } from '../../lib/appScope';
import { newId } from '../../lib/ids';
import { toUnix } from '../../lib/time';
import { recordEvent } from '../events';
import { kickWebhookOutbox } from '../webhookOutbox';
import { customerNamedBy } from './creditReservations';
import { BillingEngineError, invalid, missing } from './errors';
import { addIntervals } from './periods';
import { engineNow } from './runtime';
import { eq } from 'drizzle-orm';

export function toFeatureDTO(row: FeatureRow): EntitlementFeature {
  return {
    id: row.publicId,
    object: 'entitlements.feature',
    livemode: row.livemode,
    lookup_key: row.lookupKey,
    name: row.name,
    active: row.active,
    value_type: row.valueType,
    combination: row.combination,
    metadata: row.metadata,
    created: toUnix(row.createdAt),
  };
}

export function toProductFeatureDTO(row: ProductFeatureRow, feature: FeatureRow): ProductFeature {
  return {
    id: row.publicId,
    object: 'product_feature',
    livemode: row.livemode,
    product: row.productPublicId,
    entitlement_feature: toFeatureDTO(feature),
    value: row.value,
    duration: row.duration
      ? { interval: row.duration.interval, interval_count: row.duration.intervalCount }
      : null,
  };
}

/** Stable per customer and feature: the same access always has the same id. */
function entitlementId(customerPublicId: string, featurePublicId: string): string {
  const digest = createHash('sha256')
    .update(`${customerPublicId}:${featurePublicId}`)
    .digest('hex');
  return `ent_${digest.slice(0, 24)}`;
}

function toActiveEntitlements(
  customerPublicId: string,
  entries: readonly ActiveFeatureValue[],
  features: readonly FeatureRow[],
): ActiveEntitlement[] {
  const byId = new Map(features.map((feature) => [feature.id, feature]));
  return entries.map((entry) => {
    const feature = byId.get(entry.featureId);
    if (!feature) throw new Error('an entitled feature vanished');
    return {
      id: entitlementId(customerPublicId, feature.publicId),
      object: 'entitlements.active_entitlement',
      livemode: feature.livemode,
      feature: feature.publicId,
      lookup_key: feature.lookupKey,
      value: entry.value,
    };
  });
}

interface EntitledCustomer {
  readonly id: string;
  readonly publicId: string;
  readonly testClockId: string | null;
}

/** What a customer is entitled to right now (their clock), sorted by lookup key. */
export async function activeEntitlements(
  db: DatabaseOrTransaction,
  customer: EntitledCustomer,
  /**
   * An app scope reads only the features attached to its own products — a
   * bundle's included (ADR 0027 D2, `featuresInScope`); `null`: all.
   */
  appScope: AppScope = null,
): Promise<ActiveEntitlement[]> {
  const now = await engineNow(db, customer.testClockId);
  const entries = await activeFeatureValuesForCustomer(db, customer.id, now);
  const features = await findFeaturesByIds(
    db,
    entries.map((entry) => entry.featureId),
    appScope,
  );
  const visible = new Set(features.map((feature) => feature.id));
  return toActiveEntitlements(
    customer.publicId,
    entries.filter((entry) => visible.has(entry.featureId)),
    features,
  );
}

/**
 * `GET /v1/entitlements/active_entitlements`: by `customer` or `oxy_account`
 * (an account with no customer of this merchant holds nothing: an empty
 * list), optionally only the feature with `lookup_key`. Computed on the
 * customer's clock, so a grant that ran out is gone before the scheduler has
 * refreshed the summary.
 */
export async function listActiveEntitlements(
  merchant: MerchantRow,
  input: {
    customer?: string | undefined;
    oxyAccount?: string | undefined;
    lookupKey?: string | undefined;
    /** The app scope the caller is confined to (ADR 0027 D2). */
    appScope?: AppScope | undefined;
  },
): Promise<ActiveEntitlement[]> {
  const db = getDb();
  const customer = await customerNamedBy(db, merchant, input);
  if (!customer) return [];
  const all = await activeEntitlements(db, customer, input.appScope ?? null);
  return input.lookupKey === undefined
    ? all
    : all.filter((entitlement) => entitlement.lookup_key === input.lookupKey);
}

/**
 * Recompute one customer's summary on their clock and, when it moved, store it
 * and record `entitlements.active_entitlement_summary.updated` — on the
 * caller's transaction, the one that moved it (it MUST run inside one: the
 * summary row's lock is what serializes two publishers). Always stores when
 * the customer's next time-driven change falls (`next_action_at`).
 */
export async function refreshEntitlementSummary(
  tx: DatabaseOrTransaction,
  merchantId: string,
  customerId: string,
): Promise<void> {
  const [customer] = await tx
    .select({ publicId: customers.publicId, testClockId: customers.testClockId })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (!customer) throw new Error('customer vanished');
  const now = await engineNow(tx, customer.testClockId);
  const entries = await activeFeatureValuesForCustomer(tx, customerId, now);
  const next = await nextEntitlementChangeAt(tx, customerId, now);
  if (!(await storeSummaryIfChanged(tx, customerId, entries, next))) return;
  const merchant = await findMerchantById(tx, merchantId);
  if (!merchant) throw new Error('merchant vanished');
  const features = await findFeaturesByIds(
    tx,
    entries.map((entry) => entry.featureId),
  );
  const summary: ActiveEntitlementSummary = {
    object: 'entitlements.active_entitlement_summary',
    livemode: merchant.livemode,
    customer: customer.publicId,
    entitlements: {
      object: 'list',
      data: toActiveEntitlements(customer.publicId, entries, features),
      has_more: false,
      url: `/v1/entitlements/active_entitlements?customer=${customer.publicId}`,
    },
  };
  await recordEvent(tx, {
    merchantId,
    type: 'entitlements.active_entitlement_summary.updated',
    object: summary,
  });
}

async function refreshMany(
  tx: DatabaseOrTransaction,
  merchantId: string,
  customerIds: readonly string[],
) {
  for (const customerId of customerIds) await refreshEntitlementSummary(tx, merchantId, customerId);
}

/**
 * The scheduler's pass (`runBillingEnginePass`): every summary whose
 * `next_action_at` has passed on its customer's clock (a grant ran out) is
 * refreshed, each in its own transaction. Answers how many were refreshed.
 */
export async function refreshDueEntitlementSummaries(
  options: { readonly testClockId?: string; readonly limit?: number } = {},
): Promise<number> {
  const db = getDb();
  const due = await findDueEntitlementSummaries(db, {
    limit: options.limit ?? 50,
    ...(options.testClockId ? { testClockId: options.testClockId } : {}),
  });
  for (const { customerId, merchantId } of due) {
    await db.transaction((tx) => refreshEntitlementSummary(tx, merchantId, customerId));
  }
  if (due.length > 0) kickWebhookOutbox();
  return due.length;
}

// ---- Features and attachments -------------------------------------------------------------

export async function createFeature(
  merchant: MerchantRow,
  input: {
    lookupKey: string;
    name: string;
    valueType?: EntitlementFeatureValueType | undefined;
    combination?: EntitlementFeatureCombination | undefined;
    metadata: Record<string, string>;
  },
): Promise<FeatureRow> {
  const valueType = input.valueType ?? 'boolean';
  if (valueType === 'quantity' && input.combination === undefined) {
    throw new BillingEngineError(
      'parameter_missing',
      'a quantity feature names its combination: max or sum',
      'combination',
    );
  }
  if (valueType === 'boolean' && input.combination !== undefined) {
    throw invalid('only a quantity feature has a combination', 'combination');
  }
  const row = await insertFeature(getDb(), {
    publicId: newId('feat'),
    merchantId: merchant.id,
    lookupKey: input.lookupKey,
    name: input.name,
    valueType,
    combination: input.combination ?? null,
    metadata: input.metadata,
  });
  if (row === 'lookup_key_taken') {
    throw new BillingEngineError(
      'feature_lookup_key_taken',
      'a feature with this lookup_key exists; lookup keys are never reused',
      'lookup_key',
    );
  }
  return row;
}

/**
 * Archiving a feature (`active: false`) withdraws it from every summary that
 * held it. The writes below run in the caller's transaction and are called
 * only by the catalog review (`services/catalog/catalogReview.ts`), which
 * decides whether a change applies now, is proposed or is refused (ADR 0027
 * D11). `value_type` and `combination` never change (the contract has no
 * such parameter).
 */
export async function updateFeatureFieldsIn(
  tx: Transaction,
  merchant: MerchantRow,
  publicId: string,
  patch: { name?: string; active?: boolean; metadata?: MetadataPatch },
): Promise<FeatureRow> {
  const feature = await findFeatureForMerchant(tx, publicId, merchant.id);
  if (!feature) throw missing('feature');
  const updated = await updateFeature(tx, feature.id, patch);
  if (updated === 'limit_exceeded') throw invalid('metadata limit exceeded', 'metadata');
  if (patch.active !== undefined && patch.active !== feature.active) {
    await refreshMany(tx, merchant.id, await customersGrantedFeature(tx, feature.id));
  }
  return updated;
}

/** What an attachment grants besides the feature itself. */
export interface AttachmentTerms {
  readonly value?: string | undefined;
  readonly duration?:
    | { readonly interval: RecurringInterval; readonly intervalCount?: number | undefined }
    | undefined;
}

/**
 * The attachment's `value` checked against the feature's type (a CHECK cannot
 * read the feature): required for `quantity`, refused for `boolean`; and its
 * `duration` at most three years, a recurring price's bound.
 */
function attachmentTerms(feature: FeatureRow, terms: AttachmentTerms) {
  if (feature.valueType === 'quantity' && terms.value === undefined) {
    throw new BillingEngineError(
      'parameter_missing',
      'a quantity feature is attached with the value this product grants',
      'value',
    );
  }
  if (feature.valueType === 'boolean' && terms.value !== undefined) {
    throw invalid('a boolean feature carries no value', 'value');
  }
  let duration: ProductFeatureRow['duration'] = null;
  if (terms.duration) {
    const intervalCount = terms.duration.intervalCount ?? 1;
    const max = RECURRING_INTERVAL_COUNT_MAX[terms.duration.interval];
    if (intervalCount > max) {
      throw invalid(
        `a duration is at most three years (${max} ${terms.duration.interval}s)`,
        'duration[interval_count]',
      );
    }
    duration = { interval: terms.duration.interval, intervalCount };
  }
  return { value: terms.value ?? null, duration };
}

export async function attachProductFeatureIn(
  tx: Transaction,
  merchant: MerchantRow,
  productPublicId: string,
  featurePublicId: string,
  terms: AttachmentTerms = {},
): Promise<{ attachment: ProductFeatureRow; feature: FeatureRow }> {
  const product = await findProductForMerchant(tx, productPublicId, merchant.id);
  if (!product) throw missing('product');
  const feature = await findFeatureForMerchant(tx, featurePublicId, merchant.id);
  if (!feature) throw missing('feature', 'entitlement_feature');
  const attachment = await attachFeature(tx, {
    publicId: newId('prodft'),
    merchantId: merchant.id,
    productId: product.id,
    featureId: feature.id,
    ...attachmentTerms(feature, terms),
  });
  if (attachment === 'already_attached') {
    throw new BillingEngineError(
      'resource_already_exists',
      'this product already grants this feature',
      'entitlement_feature',
    );
  }
  await refreshMany(tx, merchant.id, await customersSubscribedToProduct(tx, product.id));
  return { attachment, feature };
}

/**
 * Detaching stops the product granting the feature through subscriptions at
 * once. Grants already made by a paid one-time purchase stay until they run
 * out: the customer paid for that time.
 */
export async function detachProductFeatureIn(
  tx: Transaction,
  merchant: MerchantRow,
  productPublicId: string,
  attachmentPublicId: string,
): Promise<ProductFeatureRow> {
  const product = await findProductForMerchant(tx, productPublicId, merchant.id);
  if (!product) throw missing('product');
  const attachment = await findProductFeature(tx, attachmentPublicId, product.id);
  if (!attachment) throw missing('product feature');
  await detachFeature(tx, attachment.id);
  await refreshMany(tx, merchant.id, await customersSubscribedToProduct(tx, product.id));
  return attachment;
}

// ---- Grants from one-time purchases ------------------------------------------------------

/**
 * One grant's contribution: a `sum` feature's value times the line's quantity
 * (two 10-seat packs are 20 seats), a `max` feature's value as it is, `null`
 * for a boolean feature. The duration is NOT multiplied by the quantity: two
 * 30-day passes bought at once are one 30-day pass.
 */
function grantValue(line: GrantableLine): string | null {
  if (line.value === null) return null;
  if (line.combination === 'sum') return (BigInt(line.value) * BigInt(line.quantity)).toString();
  return line.value;
}

async function grantLines(
  tx: DatabaseOrTransaction,
  owner: { readonly merchantId: string; readonly customerId: string },
  sourceType: 'checkout_session_line_item' | 'invoice_line_item',
  lines: readonly GrantableLine[],
  paidAt: Date,
): Promise<void> {
  if (lines.length === 0) return;
  await insertEntitlementGrants(
    tx,
    lines.map((line) => ({
      merchantId: owner.merchantId,
      customerId: owner.customerId,
      featureId: line.featureId,
      sourceType,
      lineId: line.lineId,
      value: grantValue(line),
      startsAt: paidAt,
      endsAt: addIntervals(paidAt, line.interval, line.intervalCount),
    })),
  );
  await refreshEntitlementSummary(tx, owner.merchantId, owner.customerId);
}

async function customerClock(tx: DatabaseOrTransaction, customerId: string): Promise<Date> {
  const [customer] = await tx
    .select({ testClockId: customers.testClockId })
    .from(customers)
    .where(eq(customers.id, customerId));
  if (!customer) throw new Error('customer vanished');
  return engineNow(tx, customer.testClockId);
}

/**
 * A payment-mode Checkout Session that is now paid (or needed no payment):
 * its lines grant their products' time-boxed features to the session's
 * customer, from now on the customer's clock. A session without a customer
 * grants nothing (there is no one to hold it). In the completion's
 * transaction; idempotent per line and feature.
 */
export async function grantEntitlementsForCheckoutSession(
  tx: DatabaseOrTransaction,
  session: Pick<CheckoutSessionRow, 'id' | 'merchantId' | 'customerId' | 'mode' | 'paymentStatus'>,
): Promise<void> {
  if (session.mode !== 'payment' || session.customerId === null) return;
  if (session.paymentStatus === 'unpaid') return;
  const lines = await grantableCheckoutLines(tx, session.id);
  if (lines.length === 0) return;
  const paidAt = await customerClock(tx, session.customerId);
  await grantLines(
    tx,
    { merchantId: session.merchantId, customerId: session.customerId },
    'checkout_session_line_item',
    lines,
    paidAt,
  );
}

/**
 * An invoice that is now paid: its lines of ONE-TIME prices grant their
 * products' time-boxed features from the paid time. In `transitionInvoice`'s
 * transaction; idempotent per line and feature.
 */
export async function grantEntitlementsForInvoice(
  tx: DatabaseOrTransaction,
  invoice: Pick<InvoiceRow, 'id' | 'merchantId' | 'customerId' | 'testClockId' | 'paidAt'>,
): Promise<void> {
  const lines = await grantableInvoiceLines(tx, invoice.id);
  if (lines.length === 0) return;
  const paidAt = invoice.paidAt ?? (await engineNow(tx, invoice.testClockId));
  await grantLines(
    tx,
    { merchantId: invoice.merchantId, customerId: invoice.customerId },
    'invoice_line_item',
    lines,
    paidAt,
  );
}

/**
 * A refund returned the WHOLE of this payment: the purchase it paid — its
 * Checkout Session or its invoice — is over, so its grants end now (each
 * customer's clock), in the refund's transaction. A partial refund ends
 * nothing.
 */
export async function endEntitlementGrantsPaidBy(
  tx: DatabaseOrTransaction,
  paymentIntentId: string,
): Promise<void> {
  const purchases: {
    readonly purchase: { checkoutSessionId: string } | { invoiceId: string };
    readonly merchantId: string;
    readonly customerId: string;
  }[] = [];
  const session = await findSessionByIntentId(tx, paymentIntentId);
  if (session?.customerId) {
    purchases.push({
      purchase: { checkoutSessionId: session.id },
      merchantId: session.merchantId,
      customerId: session.customerId,
    });
  }
  const invoice = await findInvoiceByPaymentIntent(tx, paymentIntentId);
  if (invoice) {
    purchases.push({
      purchase: { invoiceId: invoice.id },
      merchantId: invoice.merchantId,
      customerId: invoice.customerId,
    });
  }
  for (const { purchase, merchantId, customerId } of purchases) {
    const ended = await endEntitlementGrantsOfPurchase(
      tx,
      purchase,
      await customerClock(tx, customerId),
    );
    await refreshMany(tx, merchantId, ended);
  }
}
