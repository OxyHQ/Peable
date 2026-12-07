/**
 * `filterFirstPartyMetadata` — the helper that gates which payment-intent
 * metadata flows to the Stripe provider for first-party merchants.
 *
 * Rules:
 * - Only `oxy_product_id` and `oxy_offer_id` are forwarded.
 * - Empty / missing values are omitted.
 * - Non-first-party merchants get `{}`.
 *
 * No database, no provider, no network — pure function, easy to cover.
 */
import { describe, expect, test } from 'bun:test';
import { filterFirstPartyMetadata } from '../createIntent';

describe('filterFirstPartyMetadata', () => {
  test('non-first-party merchant gets empty object', () => {
    expect(
      filterFirstPartyMetadata({ oxy_product_id: 'prod_1', oxy_offer_id: 'offer_a' }, false),
    ).toEqual({});
  });

  test('first-party merchant forwards only the two allowlist keys', () => {
    const result = filterFirstPartyMetadata(
      {
        oxy_product_id: 'prod_1',
        oxy_offer_id: 'offer_a',
        customer_email: 'buyer@example.com',
        note: 'Jane Buyer',
      },
      true,
    );
    expect(result).toEqual({ oxy_product_id: 'prod_1', oxy_offer_id: 'offer_a' });
  });

  test('drops keys not on the allowlist from first-party input', () => {
    const result = filterFirstPartyMetadata({ customer_email: 'a@b.com', shipping: 'fast' }, true);
    expect(result).toEqual({});
  });

  test('omits empty string values', () => {
    const result = filterFirstPartyMetadata({ oxy_product_id: '', oxy_offer_id: 'valid' }, true);
    expect(result).toEqual({ oxy_offer_id: 'valid' });
  });

  test('handles undefined input', () => {
    expect(filterFirstPartyMetadata(undefined, true)).toEqual({});
    expect(filterFirstPartyMetadata(undefined, false)).toEqual({});
  });

  test('handles empty object input', () => {
    expect(filterFirstPartyMetadata({}, true)).toEqual({});
    expect(filterFirstPartyMetadata({}, false)).toEqual({});
  });
});
