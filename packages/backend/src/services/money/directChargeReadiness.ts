/**
 * Whether an account can take a direct card charge (ADR 0015) — ONE rule.
 *
 * The charge-time check (`assertDirectChargeReady`, run when a payment or a
 * Checkout Session is created, against a fresh provider read) and the public
 * `direct_charges_ready` on the account objects (read from the last stored
 * provider read) both ask {@link directChargeBlocker}. They can differ only in
 * how fresh the facts are, never in what they require: a platform that gates on
 * the field is gating on exactly what the charge will then ask.
 *
 * Nothing here names a provider. What the provider reports is mapped to these
 * facts by its adapter (`getAccount`), and `payable` / `transfers_capability`
 * (settling to a seller by transfer) play no part.
 */
import { PEABLE_MERCHANT_TERMS_VERSION } from '@peable.to/contracts/vocabulary/connect';
import type { DirectChargeBlocker } from '@peable.to/contracts/vocabulary/connect';
import {
  hasCardHalf,
  type ConnectedAccountRow,
} from '../../db/accounts/connectedAccountRepository';
import { selectStoredProvider } from '../providers/environmentGuard';
import { isAccountHoldingProvider } from '../providers/provider';

export type { DirectChargeBlocker };

/** Everything the rule reads, wherever it was read from. */
export interface DirectChargeFacts {
  /** Whether the account has a card half at all. */
  readonly hasCardAccount: boolean;
  /** Whether this deployment has a card provider on for the account's mode. */
  readonly providerAvailable: boolean;
  /** The terms version the account holder accepted, if any. */
  readonly acceptedTermsVersion: string | null;
  /**
   * Whether the provider account was opened for direct charges. `null`: never
   * read (a row that predates the column, until its next sync).
   */
  readonly directChargesConfigured: boolean | null;
  readonly cardPaymentsCapability: 'active' | 'pending' | 'inactive' | null;
  readonly chargesEnabled: boolean;
}

/** The first thing that keeps the account from taking a direct charge, or `null`. */
export function directChargeBlocker(facts: DirectChargeFacts): DirectChargeBlocker | null {
  if (!facts.hasCardAccount) return 'no_card_account';
  if (!facts.providerAvailable) return 'provider_unavailable';
  if (facts.acceptedTermsVersion !== PEABLE_MERCHANT_TERMS_VERSION) return 'terms_not_accepted';
  if (facts.directChargesConfigured === null) return 'not_synced';
  if (!facts.directChargesConfigured) return 'account_not_configured';
  if (facts.cardPaymentsCapability !== 'active') return 'card_payments_not_active';
  if (!facts.chargesEnabled) return 'charges_disabled';
  return null;
}

/** Whether this deployment can act on the account's card half in its own mode. */
export function cardProviderAvailable(
  account: Pick<ConnectedAccountRow, 'provider' | 'livemode'>,
): boolean {
  if (!account.provider) return false;
  const provider = selectStoredProvider(account.provider, account.livemode);
  return provider !== undefined && isAccountHoldingProvider(provider);
}

/** The facts as stored: the last provider read, no round trip. */
export function storedDirectChargeFacts(account: ConnectedAccountRow): DirectChargeFacts {
  return {
    hasCardAccount: hasCardHalf(account),
    providerAvailable: cardProviderAvailable(account),
    acceptedTermsVersion: account.tosAcceptance?.termsVersion ?? null,
    directChargesConfigured: account.directChargesConfigured,
    cardPaymentsCapability: account.cardPaymentsCapability,
    chargesEnabled: account.chargesEnabled,
  };
}

/** What the public account objects carry. */
export function directChargeReadinessOf(account: ConnectedAccountRow): {
  readonly ready: boolean;
  readonly blocker: DirectChargeBlocker | null;
} {
  const blocker = directChargeBlocker(storedDirectChargeFacts(account));
  return { ready: blocker === null, blocker };
}
