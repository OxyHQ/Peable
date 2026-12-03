import { describe, expect, it } from 'bun:test';
import { createTaxLocationEvidenceParams } from '@peable.to/contracts';
import { evaluateEvidence } from '../evidence';
import { registrationCovers, validateRegistration } from '../jurisdictions';

const billing = (country: string, extra: Record<string, string> = {}) => ({
  type: 'billing_address' as const,
  address: { country, ...extra },
});

describe('customer location evidence', () => {
  it('places an EU customer on two agreeing kinds of evidence, never one', () => {
    expect(evaluateEvidence([billing('DE')], undefined).status).toBe('insufficient');
    const two = evaluateEvidence(
      [billing('DE'), { type: 'ip_address', ip_address: '203.0.113.7', country: 'DE' }],
      'salt',
    );
    expect(two).toMatchObject({
      status: 'sufficient',
      rule: 'eu_digital_two_items',
      country: 'DE',
    });
    // The address is never stored; only its salted hash.
    expect(JSON.stringify(two.items)).not.toContain('203.0.113.7');
    expect(
      evaluateEvidence(
        [billing('DE'), { type: 'ip_address', ip_address: '203.0.113.7', country: 'FR' }],
        undefined,
      ).status,
    ).toBe('conflicting');
    // Two agreeing kinds outweigh one contradicting kind.
    expect(
      evaluateEvidence(
        [
          billing('FR'),
          { type: 'bank_country', country: 'FR' },
          { type: 'ip_address', ip_address: '203.0.113.7', country: 'ES' },
        ],
        undefined,
      ),
    ).toMatchObject({ status: 'sufficient', country: 'FR' });
  });

  it('with the declared country accepted, a lone or contradicted billing country places an EU payer', () => {
    const declared = { declaredCountryIsEnough: true };
    expect(
      evaluateEvidence([billing('ES', { postal_code: '08004' })], undefined, declared),
    ).toMatchObject({
      status: 'sufficient',
      rule: 'declared_country',
      country: 'ES',
    });
    // A connection in another country does not stop the payer paying: tax follows the declaration.
    expect(
      evaluateEvidence(
        [billing('ES'), { type: 'ip_address', ip_address: '203.0.113.7', country: 'US' }],
        undefined,
        declared,
      ),
    ).toMatchObject({ status: 'sufficient', rule: 'declared_country', country: 'ES' });
    // Two agreeing kinds are still judged by the jurisdiction's own rule.
    expect(
      evaluateEvidence(
        [billing('ES'), { type: 'ip_address', ip_address: '203.0.113.7', country: 'ES' }],
        undefined,
        declared,
      ),
    ).toMatchObject({ status: 'sufficient', rule: 'eu_digital_two_items', country: 'ES' });
    // Never without a billing address, and never for the tax API's own default.
    expect(
      evaluateEvidence(
        [{ type: 'ip_address', ip_address: '203.0.113.7', country: 'ES' }],
        undefined,
        declared,
      ).status,
    ).toBe('insufficient');
    expect(evaluateEvidence([billing('DE')], undefined).status).toBe('insufficient');
  });

  it('places a US customer only by a billing address with state and postal code', () => {
    expect(
      evaluateEvidence(
        [{ type: 'ip_address', ip_address: '198.51.100.1', country: 'US' }],
        undefined,
      ).status,
    ).toBe('insufficient');
    expect(evaluateEvidence([billing('US', { state: 'CA' })], undefined).status).toBe(
      'insufficient',
    );
    expect(
      evaluateEvidence([billing('US', { state: 'CA', postal_code: '94103' })], undefined),
    ).toMatchObject({ status: 'sufficient', country: 'US', state: 'CA' });
  });

  it('refuses language, currency or timezone as evidence', () => {
    // The same request with a real kind of evidence is accepted, so the type is what is refused.
    expect(
      createTaxLocationEvidenceParams.safeParse({
        customer_ref: 'acct_1',
        evidence: [{ type: 'bank_country', country: 'DE' }],
      }).success,
    ).toBe(true);
    for (const type of ['language', 'currency', 'timezone', 'locale'])
      expect(
        createTaxLocationEvidenceParams.safeParse({
          customer_ref: 'acct_1',
          evidence: [{ type, country: 'DE' }],
        }).success,
      ).toBe(false);
  });
});

describe('registrations', () => {
  it('validates the scheme against its country', () => {
    expect(validateRegistration('US', 'NY', 'us_state_sales_tax')).toBeNull();
    expect(validateRegistration('US', null, 'us_state_sales_tax')).not.toBeNull();
    expect(validateRegistration('IE', null, 'eu_oss_non_union')).toBeNull();
    expect(validateRegistration('GB', null, 'eu_oss_non_union')).not.toBeNull();
    expect(validateRegistration('US', null, 'standard')).not.toBeNull();
  });

  it('covers by scheme: OSS every member state, a US registration its state', () => {
    const oss = { country: 'IE', state: null, scheme: 'eu_oss_non_union' as const };
    expect(registrationCovers(oss, 'DE', null)).toBe(true);
    expect(registrationCovers(oss, 'GB', null)).toBe(false);
    const ny = { country: 'US', state: 'NY', scheme: 'us_state_sales_tax' as const };
    expect(registrationCovers(ny, 'US', 'NY')).toBe(true);
    expect(registrationCovers(ny, 'US', 'TX')).toBe(false);
  });
});
