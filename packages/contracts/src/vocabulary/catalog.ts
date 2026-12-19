// The catalog's and the billing engine platform's closed value sets (ADR 0016,
// ADR 0018): what a price, a coupon, a test clock, a meter and the billing
// settings can say, and the bounds the gateway enforces — restated so a form
// can say them first. Zod-free: the wallet bundles this.
import { type CurrencyCode, decimalsFor } from './money';

/** How a price's amount is computed from a quantity. */
export const PRICE_BILLING_SCHEMES = ['per_unit', 'tiered'] as const;
export type PriceBillingScheme = (typeof PRICE_BILLING_SCHEMES)[number];

/**
 * How a tiered price reads its tiers.
 *
 *  - `volume`    — the WHOLE quantity is priced at the tier it falls into.
 *  - `graduated` — each unit is priced at the tier it falls into, so a
 *                  quantity crossing two tiers pays each tier's rate for its
 *                  share, plus the flat amount of every tier it reaches.
 */
export const PRICE_TIERS_MODES = ['graduated', 'volume'] as const;
export type PriceTiersMode = (typeof PRICE_TIERS_MODES)[number];

/** `recurring` when the price has a recurring component, `one_time` otherwise. */
export const PRICE_TYPES = ['one_time', 'recurring'] as const;
export type PriceType = (typeof PRICE_TYPES)[number];

export const RECURRING_INTERVALS = ['day', 'week', 'month', 'year'] as const;
export type RecurringInterval = (typeof RECURRING_INTERVALS)[number];

/**
 * `licensed` bills the quantity on the subscription. `metered` bills the usage
 * a meter (`recurring.meter`, `mtr_…`) aggregated over the period, in arrears.
 */
export const RECURRING_USAGE_TYPES = ['licensed', 'metered'] as const;
export type RecurringUsageType = (typeof RECURRING_USAGE_TYPES)[number];

/**
 * Whether a price includes tax (Peable Tax, ADR 0011). `unspecified` defers to
 * the merchant's default tax behavior; once a price says `inclusive` or
 * `exclusive` it can never change.
 */
export const PRICE_TAX_BEHAVIORS = ['inclusive', 'exclusive', 'unspecified'] as const;
export type PriceTaxBehavior = (typeof PRICE_TAX_BEHAVIORS)[number];

export const TRANSFORM_QUANTITY_ROUNDS = ['up', 'down'] as const;
export type TransformQuantityRound = (typeof TRANSFORM_QUANTITY_ROUNDS)[number];

/** How long a coupon's discount lasts once applied to a subscription. */
export const COUPON_DURATIONS = ['once', 'repeating', 'forever'] as const;
export type CouponDuration = (typeof COUPON_DURATIONS)[number];

/** The bounds the gateway enforces, published so a form can say them first. */
export const CATALOG_LIMITS = Object.freeze({
  productNameMax: 250,
  productDescriptionMax: 40_000,
  productImagesMax: 8,
  urlMax: 2048,
  unitLabelMax: 12,
  statementDescriptorMax: 22,
  marketingFeaturesMax: 15,
  marketingFeatureNameMax: 80,
  priceNicknameMax: 250,
  lookupKeyMax: 200,
  lookupKeysFilterMax: 10,
  priceTiersMax: 250,
  couponIdMax: 64,
  couponNameMax: 40,
  couponAppliesToProductsMax: 100,
  couponDurationInMonthsMax: 1200,
  promotionCodeMax: 64,
  idsFilterMax: 100,
});

/**
 * The largest amount the catalog stores, in whole units of any currency, so a
 * FAIR amount (8 decimals) and a EUR amount (2) are bounded at the same real
 * size rather than the same number of digits.
 */
export const CATALOG_MAX_WHOLE_UNITS = 1_000_000_000n;

/** The largest base-unit amount of `currency` the catalog accepts. */
export function maxBaseUnits(currency: CurrencyCode): bigint {
  return CATALOG_MAX_WHOLE_UNITS * 10n ** BigInt(decimalsFor(currency)) - 1n;
}

/** The longest a recurring interval may be: three years, in each unit. */
export const RECURRING_INTERVAL_COUNT_MAX: Readonly<Record<RecurringInterval, number>> =
  Object.freeze({
    day: 1095,
    week: 156,
    month: 36,
    year: 3,
  });

// ---- Test clocks -------------------------------------------------------------

export const TEST_CLOCK_STATUSES = ['ready', 'advancing', 'internal_failure'] as const;
export type TestClockStatus = (typeof TEST_CLOCK_STATUSES)[number];

// ---- Billing settings --------------------------------------------------------

/** What dunning does to a subscription once the last retry has failed. */
export const DUNNING_FINAL_ACTIONS = ['cancel', 'unpaid', 'past_due'] as const;
export type DunningFinalAction = (typeof DUNNING_FINAL_ACTIONS)[number];

/** What happens to the invoice itself once the last retry has failed. */
export const DUNNING_INVOICE_ACTIONS = ['leave_open', 'mark_uncollectible'] as const;
export type DunningInvoiceAction = (typeof DUNNING_INVOICE_ACTIONS)[number];

/** The bounds the gateway enforces on billing settings. */
export const BILLING_SETTINGS_LIMITS = Object.freeze({
  retriesMax: 8,
  retryDaysMax: 60,
  daysUntilDueMax: 365,
  invoicePrefixPattern: '^[A-Z0-9]{3,12}$',
});

// ---- Catalog review (ADR 0027 D11) -------------------------------------------

/**
 * What a second person must approve on a merchant whose billing settings
 * require catalog review (`catalog_review.required`): every change to what is
 * sold, at what price, under which lookup key, and what a product grants.
 *
 *  - `create_price`: a new price (`POST /v1/prices`).
 *  - `update_price`: a price's `active`, `lookup_key` (a set, a clear or a
 *    `transfer_lookup_key`) or `tax_behavior` moving; `nickname` and
 *    `metadata` alone apply at once.
 *  - `attach_feature` / `detach_feature`: what a product grants.
 *  - `update_feature`: a feature's `active` moving (archiving one withdraws it
 *    from every product that grants it).
 *  - `update_billing_settings`: turning `catalog_review` off.
 */
export const CATALOG_CHANGE_KINDS = [
  'create_price',
  'update_price',
  'update_product',
  'attach_feature',
  'detach_feature',
  'update_feature',
  'update_billing_settings',
] as const;
export type CatalogChangeKind = (typeof CATALOG_CHANGE_KINDS)[number];

/**
 * `pending` until a second owner or admin approves it (applied), anyone
 * allowed rejects it, or it expires: its time ran out, or the catalog moved
 * since it was proposed, so it can no longer apply as proposed.
 */
export const CATALOG_CHANGE_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export type CatalogChangeStatus = (typeof CATALOG_CHANGE_STATUSES)[number];

/** How long a proposal waits for its decision: fourteen days. */
export const CATALOG_CHANGE_TTL_SECONDS = 14 * 24 * 60 * 60;

// ---- Meters ------------------------------------------------------------------

/** How a meter combines a period's events into the quantity billed. */
export const METER_AGGREGATIONS = ['sum', 'count', 'last'] as const;
export type MeterAggregation = (typeof METER_AGGREGATIONS)[number];

export const METER_STATUSES = ['active', 'inactive'] as const;
export type MeterStatus = (typeof METER_STATUSES)[number];

// ---- Entitlements (ADR 0018 §6, ADR 0027 D5) -----------------------------------

/**
 * What a feature's entitlement carries. `boolean`: the customer has it or not
 * (`value` is `null`). `quantity`: it carries a whole number (a storage limit,
 * seats), set on each product that grants it and combined across the
 * customer's granting sources by the feature's `combination`. Fixed when the
 * feature is created: changing it would silently change everyone's access.
 */
export const ENTITLEMENT_FEATURE_VALUE_TYPES = ['boolean', 'quantity'] as const;
export type EntitlementFeatureValueType = (typeof ENTITLEMENT_FEATURE_VALUE_TYPES)[number];

/**
 * How a `quantity` feature's values combine across the sources that grant it.
 * `max`: the largest one (a storage limit). `sum`: their total, each source's
 * value multiplied by its subscription item's or line's quantity (seats).
 */
export const ENTITLEMENT_FEATURE_COMBINATIONS = ['max', 'sum'] as const;
export type EntitlementFeatureCombination = (typeof ENTITLEMENT_FEATURE_COMBINATIONS)[number];

/**
 * A quantity value's largest spelling: 18 digits, so a sum across sources
 * stays exact as `bigint` and `numeric` and never meets a float.
 */
export const ENTITLEMENT_VALUE_MAX_DIGITS = 18;

/**
 * What created an entitlement grant (a time-boxed entitlement from a one-time
 * purchase): a payment-mode Checkout Session's line, or a paid invoice's line
 * of a one-time price.
 */
export const ENTITLEMENT_GRANT_SOURCE_TYPES = [
  'checkout_session_line_item',
  'invoice_line_item',
] as const;
export type EntitlementGrantSourceType = (typeof ENTITLEMENT_GRANT_SOURCE_TYPES)[number];

// ---- Billing credits (ADR 0027 D6) ---------------------------------------------

/**
 * A credit grant's category, Stripe's: `paid` credits were bought, `promotional`
 * ones given. Neither is money: credits are app units, never redeemable.
 */
export const CREDIT_GRANT_CATEGORIES = ['paid', 'promotional'] as const;
export type CreditGrantCategory = (typeof CREDIT_GRANT_CATEGORIES)[number];

/**
 * What created a credit grant. `api`: a merchant's (or an app's) request.
 * `invoice_line_item`: an invoice line whose price carries a `credit_grant`,
 * when the invoice was paid (a subscription's line: one grant per paid
 * period). `checkout_session_line_item`: a payment-mode Checkout Session's
 * line whose price carries one, when the session was paid (ADR 0027 D6).
 */
export const CREDIT_GRANT_SOURCE_TYPES = [
  'api',
  'invoice_line_item',
  'checkout_session_line_item',
] as const;
export type CreditGrantSourceType = (typeof CREDIT_GRANT_SOURCE_TYPES)[number];

/** A credit grant's `priority`, Stripe's range: the lower is spent first. */
export const CREDIT_GRANT_PRIORITY = Object.freeze({ min: 0, max: 100, default: 50 });

/**
 * A credit reservation's status (ADR 0027 D6): `held` until it is settled
 * (the consumed part spent, the rest returned), released (all returned) or
 * expired (its hold lapsed unsettled, all returned). Only `held` moves.
 */
export const CREDIT_RESERVATION_STATUSES = ['held', 'settled', 'released', 'expired'] as const;
export type CreditReservationStatus = (typeof CREDIT_RESERVATION_STATUSES)[number];

/**
 * How long a hold lasts when the reservation names no `expires_at`, and the
 * longest it may last, in seconds on the customer's clock: 15 minutes and 6
 * hours. A hold is meant to cover one unit of work (a model turn), not to park
 * credits; an unsettled hold lapses back to the balance.
 */
export const CREDIT_RESERVATION_EXPIRY = Object.freeze({
  defaultSeconds: 15 * 60,
  maxSeconds: 6 * 60 * 60,
});

/**
 * What a credit balance transaction records against ONE grant: `reservation`
 * holds credits, `settlement` spends the consumed part of a hold, `release`
 * returns the rest (a release, a settle's remainder or an expiry), and `debit`
 * spends straight from the balance when a reservation is settled after its
 * hold lapsed.
 */
export const CREDIT_BALANCE_TRANSACTION_TYPES = [
  'reservation',
  'settlement',
  'release',
  'debit',
] as const;
export type CreditBalanceTransactionType = (typeof CREDIT_BALANCE_TRANSACTION_TYPES)[number];

// Product tax codes are Peable Tax's vocabulary: `vocabulary/tax.ts` (`TAX_CODES`).
