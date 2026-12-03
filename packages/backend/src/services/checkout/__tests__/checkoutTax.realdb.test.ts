/**
 * The checkout's tax pricing against the REAL Peable Tax service — the
 * evidence rules included. The session tests fake the service at its boundary,
 * which is how an EU payer who could never be priced shipped: the fake judged
 * every billing address sufficient, the real rule asked for two kinds of
 * evidence and the checkout sent one.
 */
import { describe, expect, it } from 'bun:test';
import { eq } from 'drizzle-orm';
import type { CurrencyCode } from '@peable.to/shared-types';
import {
  gatewayDb,
  seedMerchant,
  useGatewayDatabase,
} from '../../../__tests__/helpers/gatewayTestDatabase';
import { inclusiveTaxOf } from '../../../__tests__/helpers/fakeTax';
import { taxLocationEvidence } from '../../../db/schema/tax';
import { TaxProviderUnavailableError, type TaxProvider } from '../../tax/provider';
import { createTaxService } from '../../tax/taxService';
import { checkoutTax } from '../tax';

useGatewayDatabase();

/** A provider that finds every sale standard-rated at 21%, or is down. */
function provider(down = false): TaxProvider {
  return {
    id: 'fake_tax',
    livemode: true,
    async status() {
      return { active: true, headOffice: null, missing: [] };
    },
    async ensureHeadOffice() {},
    async syncRegistration() {
      return { providerRef: 'taxreg_provider' };
    },
    async calculate(input) {
      if (down) throw new TaxProviderUnavailableError('timeout');
      return {
        providerRef: 'taxcalc_provider',
        livemode: true,
        expiresAt: null,
        lineItems: input.lineItems.map((line) => {
          const amountTax = inclusiveTaxOf(line.amount, 21n);
          return {
            reference: line.reference,
            amount: line.amount,
            amountTax,
            taxBehavior: line.taxBehavior,
            breakdown: [
              {
                country: input.customer.country,
                state: null,
                level: 'country',
                display_name: 'VAT',
                tax_type: 'vat',
                rate_percentage: '21.0',
                taxable_amount: (line.amount - amountTax).toString(),
                amount: amountTax.toString(),
                inclusive: true,
                taxability_reason: 'standard_rated',
              },
            ],
          };
        }),
      };
    },
  };
}

/** A merchant with active tax settings, registered in Ireland's OSS (so ES is a collected sale) or not at all. */
async function merchantWith(tax: ReturnType<typeof createTaxService>, registered: boolean) {
  const merchant = await seedMerchant({ environment: 'production', network: 'mainnet' });
  await tax.updateSettings(merchant, {
    legal_name: 'Example Seller, Inc.',
    head_office: { country: 'US', state: 'DE' },
    default_tax_code: 'txcd_10103000',
    default_tax_behavior: 'inclusive',
  });
  if (registered) await tax.createRegistration(merchant, { country: 'ES', scheme: 'standard' });
  await tax.approve(merchant, { userId: 'owner_1', officialApplication: true });
  return merchant;
}

const order = (
  address: { country: string; postal_code?: string },
  payer?: { ipCountry: string },
) => ({
  enabled: true,
  sessionPublicId: 'cs_test_1',
  currency: 'USD' as CurrencyCode,
  address: {
    line1: null,
    line2: null,
    city: null,
    state: null,
    postal_code: address.postal_code ?? null,
    country: address.country,
  },
  lines: [
    {
      key: 'li_1',
      amount: 599n,
      quantity: 1,
      taxCode: null,
      taxBehavior: 'inclusive' as const,
    },
  ],
  ...(payer ? { payer: { ip: '198.51.100.7', ipCountry: payer.ipCountry } } : {}),
});

describe('checkout tax against the real evidence rules', () => {
  it('prices a Spanish payer from the country alone — no street address, no second proof', async () => {
    const tax = createTaxService({ db: gatewayDb(), providers: [provider()] });
    const merchant = await merchantWith(tax, true);
    const priced = await checkoutTax(tax, merchant, order({ country: 'ES', postal_code: '08004' }));
    expect(priced.status).toBe('complete');
    expect(priced.taxes.get('li_1')).toEqual({
      amountTax: inclusiveTaxOf(599n, 21n),
      inclusive: true,
    });
    const [row] = await gatewayDb()
      .select()
      .from(taxLocationEvidence)
      .where(eq(taxLocationEvidence.merchantId, merchant.id));
    expect(row).toMatchObject({ status: 'sufficient', rule: 'declared_country', country: 'ES' });
  });

  it('records the connection’s country as the second kind of evidence, and then needs no fallback', async () => {
    const tax = createTaxService({ db: gatewayDb(), providers: [provider()], ipHashSalt: 'salt' });
    const merchant = await merchantWith(tax, true);
    const priced = await checkoutTax(
      tax,
      merchant,
      order({ country: 'ES', postal_code: '08004' }, { ipCountry: 'ES' }),
    );
    expect(priced.status).toBe('complete');
    const [row] = await gatewayDb()
      .select()
      .from(taxLocationEvidence)
      .where(eq(taxLocationEvidence.merchantId, merchant.id));
    expect(row).toMatchObject({
      status: 'sufficient',
      rule: 'eu_digital_two_items',
      country: 'ES',
    });
    // The address itself is never stored.
    expect(JSON.stringify(row?.items)).not.toContain('198.51.100.7');
  });

  it('taxes where the payer declares, not where a VPN says they are', async () => {
    const tax = createTaxService({ db: gatewayDb(), providers: [provider()] });
    const merchant = await merchantWith(tax, true);
    const priced = await checkoutTax(
      tax,
      merchant,
      order({ country: 'ES', postal_code: '08004' }, { ipCountry: 'US' }),
    );
    expect(priced.status).toBe('complete');
    const [row] = await gatewayDb()
      .select()
      .from(taxLocationEvidence)
      .where(eq(taxLocationEvidence.merchantId, merchant.id));
    expect(row).toMatchObject({ status: 'sufficient', rule: 'declared_country', country: 'ES' });
  });

  it('a seller not registered where the payer is prices it at zero tax and still completes', async () => {
    const tax = createTaxService({ db: gatewayDb(), providers: [provider()] });
    const merchant = await merchantWith(tax, false);
    const priced = await checkoutTax(tax, merchant, order({ country: 'ES' }));
    expect(priced.status).toBe('complete');
    expect(priced.taxes.get('li_1')?.amountTax).toBe(0n);
  });

  it('fails closed, with its reason, when the provider is down', async () => {
    const tax = createTaxService({ db: gatewayDb(), providers: [provider(true)] });
    const merchant = await merchantWith(tax, true);
    const priced = await checkoutTax(tax, merchant, order({ country: 'ES' }));
    expect(priced).toMatchObject({ status: 'failed', reason: 'tax_calculation_unavailable' });
  });
});
