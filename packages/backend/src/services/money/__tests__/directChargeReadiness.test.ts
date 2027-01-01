import { describe, expect, test } from 'bun:test';
import { PEABLE_MERCHANT_TERMS_VERSION } from '@peable.to/contracts/vocabulary/connect';
import { DIRECT_CHARGE_BLOCKERS } from '@peable.to/contracts/vocabulary/connect';
import {
  directChargeBlocker,
  type DirectChargeBlocker,
  type DirectChargeFacts,
} from '../directChargeReadiness';

const ready: DirectChargeFacts = {
  hasCardAccount: true,
  providerAvailable: true,
  acceptedTermsVersion: PEABLE_MERCHANT_TERMS_VERSION,
  directChargesConfigured: true,
  cardPaymentsCapability: 'active',
  chargesEnabled: true,
};

describe('directChargeBlocker (ADR 0015)', () => {
  test('an account with every fact met has no blocker', () => {
    expect(directChargeBlocker(ready)).toBeNull();
  });

  test('each missing fact is named, and the first in order wins', () => {
    const cases: [Partial<DirectChargeFacts>, DirectChargeBlocker][] = [
      [{ hasCardAccount: false }, 'no_card_account'],
      [{ providerAvailable: false }, 'provider_unavailable'],
      [{ acceptedTermsVersion: null }, 'terms_not_accepted'],
      [{ acceptedTermsVersion: '2020-01-01.0' }, 'terms_not_accepted'],
      [{ directChargesConfigured: null }, 'not_synced'],
      [{ directChargesConfigured: false }, 'account_not_configured'],
      [{ cardPaymentsCapability: 'pending' }, 'card_payments_not_active'],
      [{ cardPaymentsCapability: 'inactive' }, 'card_payments_not_active'],
      [{ cardPaymentsCapability: null }, 'card_payments_not_active'],
      [{ chargesEnabled: false }, 'charges_disabled'],
    ];
    for (const [change, blocker] of cases) {
      expect(directChargeBlocker({ ...ready, ...change })).toBe(blocker);
    }
    // Everything wrong at once: the first, in the order the contract lists.
    expect(
      directChargeBlocker({
        hasCardAccount: false,
        providerAvailable: false,
        acceptedTermsVersion: null,
        directChargesConfigured: false,
        cardPaymentsCapability: null,
        chargesEnabled: false,
      }),
    ).toBe('no_card_account');
    expect(
      directChargeBlocker({
        ...ready,
        acceptedTermsVersion: null,
        directChargesConfigured: false,
        chargesEnabled: false,
      }),
    ).toBe('terms_not_accepted');
  });

  test('the contract lists exactly the blockers the rule can return', () => {
    const seen = new Set<string>();
    for (const change of [
      { hasCardAccount: false },
      { providerAvailable: false },
      { acceptedTermsVersion: null },
      { directChargesConfigured: null },
      { directChargesConfigured: false },
      { cardPaymentsCapability: 'pending' as const },
      { chargesEnabled: false },
    ]) {
      const blocker = directChargeBlocker({ ...ready, ...change });
      if (blocker) seen.add(blocker);
    }
    expect([...seen].sort()).toEqual([...DIRECT_CHARGE_BLOCKERS].sort());
  });
});
