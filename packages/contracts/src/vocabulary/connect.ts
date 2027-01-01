// Connect and money vocabulary (ADR 0012, ADR 0015): the closed value sets of
// accounts, balances, payouts, application fees, transfers and reconciliation.
// Zod-free, like every vocabulary module.

/** Which half of an account a business type opens: the provider's two kinds. */
export const ACCOUNT_BUSINESS_TYPES = ['individual', 'company'] as const;
export type AccountBusinessType = (typeof ACCOUNT_BUSINESS_TYPES)[number];

/** A capability's state as the provider reports it; `null` on the wire means never requested. */
export const ACCOUNT_CAPABILITY_STATUSES = ['active', 'pending', 'inactive'] as const;
export type AccountCapabilityStatus = (typeof ACCOUNT_CAPABILITY_STATUSES)[number];

/**
 * What keeps an account from taking a direct card charge right now (ADR 0015).
 * The first that applies, in this order; `null` on the wire means none does.
 *
 * - `no_card_account`: the seller has no card half (a FairCoin-only seller).
 * - `provider_unavailable`: this deployment has no card provider on for the
 *   account's mode.
 * - `terms_not_accepted`: the account holder has not accepted the current
 *   payment terms (`PEABLE_MERCHANT_TERMS_VERSION`).
 * - `not_synced`: the account has not been read from the provider since this
 *   readiness was introduced; refresh it, or wait for the sync.
 * - `account_not_configured`: the provider account was not opened for direct
 *   charges (an older, transfer-only account).
 * - `card_payments_not_active`: the card payments capability is not active yet
 *   (never requested, `pending` or `inactive`): onboarding is not finished.
 * - `charges_disabled`: the provider does not allow the account to charge.
 */
export const DIRECT_CHARGE_BLOCKERS = [
  'no_card_account',
  'provider_unavailable',
  'terms_not_accepted',
  'not_synced',
  'account_not_configured',
  'card_payments_not_active',
  'charges_disabled',
] as const;
export type DirectChargeBlocker = (typeof DIRECT_CHARGE_BLOCKERS)[number];

/** Whose account an `account` is: the merchant's own, or one of its marketplace sellers. */
export const ACCOUNT_TYPES = ['merchant', 'connected'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

/** What a hosted onboarding link for the merchant's own account is for. */
export const ACCOUNT_LINK_TYPES = ['account_onboarding', 'account_update'] as const;
export type AccountLinkType = (typeof ACCOUNT_LINK_TYPES)[number];

/**
 * Which rails a seller's account was opened for (ADR 0012 D1). One seller is
 * ONE `ca_…`: `card` is the provider account a marketplace settles to by
 * transfer, `faircoin` is the seller's own watch-only key.
 */
export const CONNECTED_ACCOUNT_RAILS = ['card', 'faircoin'] as const;
export type ConnectedAccountRail = (typeof CONNECTED_ACCOUNT_RAILS)[number];

/**
 * Where a seller's FairCoin half stands: `pending` until the seller registers
 * a key, `active` once they did.
 */
export const CONNECTED_ACCOUNT_FAIRCOIN_STATUSES = ['pending', 'active'] as const;
export type ConnectedAccountFaircoinStatus = (typeof CONNECTED_ACCOUNT_FAIRCOIN_STATUSES)[number];

export const PAYOUT_INTERVALS = ['manual', 'daily', 'weekly', 'monthly'] as const;
export type PayoutInterval = (typeof PAYOUT_INTERVALS)[number];

export const PAYOUT_WEEKLY_ANCHORS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;
export type PayoutWeeklyAnchor = (typeof PAYOUT_WEEKLY_ANCHORS)[number];

/** Orbit's vocabulary for what moved — the provider's own types, provider-neutral. */
export const BALANCE_TRANSACTION_TYPES = [
  'charge',
  'payment',
  'refund',
  'payment_refund',
  'adjustment',
  'application_fee',
  'application_fee_refund',
  'payout',
  'payout_cancel',
  'payout_failure',
  'transfer',
  'transfer_refund',
  'dispute',
  'dispute_reversal',
  'processing_fee',
  'faircoin_payment',
  'faircoin_payment_reversal',
  'other',
] as const;
export type BalanceTransactionType = (typeof BALANCE_TRANSACTION_TYPES)[number];

/**
 * - `pending` / `available` — the provider's own status for the funds.
 * - `informational` — a FairCoin payment: recorded, never part of a payable balance.
 */
export const BALANCE_TRANSACTION_STATUSES = ['available', 'pending', 'informational'] as const;
export type BalanceTransactionStatus = (typeof BALANCE_TRANSACTION_STATUSES)[number];

/** One component of a transaction's fee. `processing_fee` is the acquirer's own. */
export const BALANCE_TRANSACTION_FEE_TYPES = [
  'application_fee',
  'processing_fee',
  'tax',
  'other',
] as const;
export type BalanceTransactionFeeType = (typeof BALANCE_TRANSACTION_FEE_TYPES)[number];

export const PAYOUT_STATUSES = ['pending', 'in_transit', 'paid', 'failed', 'canceled'] as const;
export type PayoutStatus = (typeof PAYOUT_STATUSES)[number];

export const PAYOUT_METHODS = ['standard', 'instant'] as const;
export type PayoutMethod = (typeof PAYOUT_METHODS)[number];

export const PAYOUT_DESTINATION_TYPES = ['bank_account', 'card'] as const;
export type PayoutDestinationType = (typeof PAYOUT_DESTINATION_TYPES)[number];

/**
 * A payout reconciliation report's state: `complete` once the payout is `paid`
 * and its transactions were read from the provider, `pending` before.
 */
export const PAYOUT_RECONCILIATION_STATUSES = ['complete', 'pending'] as const;
export type PayoutReconciliationStatus = (typeof PAYOUT_RECONCILIATION_STATUSES)[number];

/** What the daily reconciliation found disagreeing with the provider. Never auto-corrected. */
export const RECONCILIATION_MISMATCH_KINDS = [
  'missing_in_ledger',
  'amount_mismatch',
  'status_mismatch',
  'missing_at_provider',
  'payout_mismatch',
  'unbalanced_journal',
] as const;
export type ReconciliationMismatchKind = (typeof RECONCILIATION_MISMATCH_KINDS)[number];

/** Where one settlement stands. */
export const TRANSFER_STATUSES = [
  'pending',
  'paid',
  'partially_reversed',
  'reversed',
  'failed',
] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

/** Where one reversal of a settlement stands. */
export const TRANSFER_REVERSAL_STATUSES = ['pending', 'succeeded', 'failed'] as const;
export type TransferReversalStatus = (typeof TRANSFER_REVERSAL_STATUSES)[number];

/**
 * The agreements a merchant or a marketplace seller accepts before Peable opens
 * a card account for them (ADR 0015 §1). One version names the whole set: the
 * Oxy Terms of Service (section 24), the Oxy Privacy Policy and Stripe's Connected
 * Account Agreement. Bump it whenever any of the three changes; an acceptance
 * of an older version is refused, so the person is shown the current set.
 */
export const PEABLE_MERCHANT_TERMS_VERSION = '2026-12-02.1';

/** The application fee for a direct card charge (ADR 0015). */
export const PEABLE_APPLICATION_FEE_BPS = 200;

/** Where each agreement in {@link PEABLE_MERCHANT_TERMS_VERSION} is published. */
export const PEABLE_MERCHANT_TERMS_URLS = {
  merchant_terms: 'https://oxy.so/transparency/legal/terms/#section-25',
  privacy_notice: 'https://oxy.so/transparency/legal/privacy/#section-12',
  stripe_connected_account_agreement: 'https://stripe.com/connect-account/legal/full',
} as const;

/** Deep links within section 24 (payments for merchants and wallets) of the Oxy Terms of Service. */
export const PEABLE_MERCHANT_TERMS_SECTION_URLS = {
  stripe: 'https://oxy.so/transparency/legal/terms/#section-25-heading-2',
  fees: 'https://oxy.so/transparency/legal/terms/#section-25-heading-4',
  refunds: 'https://oxy.so/transparency/legal/terms/#section-25-heading-5',
} as const;

/**
 * The embedded components an account session can enable: onboarding and KYC,
 * account and bank management, the notification banner, and the account's own
 * payments, payouts and balances. Rendered white-label inside Orbit or a
 * platform's own dashboard; the person never visits the provider or Peable.
 */
export const ACCOUNT_SESSION_COMPONENTS = [
  'account_onboarding',
  'account_management',
  'notification_banner',
  'payments',
  'payouts',
  'balances',
] as const;
export type AccountSessionComponent = (typeof ACCOUNT_SESSION_COMPONENTS)[number];
