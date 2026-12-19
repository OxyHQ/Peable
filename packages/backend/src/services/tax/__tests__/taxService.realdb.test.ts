import { describe, expect, it } from 'bun:test';
import { exclusiveTaxOf, inclusiveTaxOf } from '../../../__tests__/helpers/fakeTax';
import { must } from '../../../__tests__/helpers/must';
import {
  gatewayDb,
  seedMerchant,
  useGatewayDatabase,
} from '../../../__tests__/helpers/gatewayTestDatabase';
import { TaxProviderUnavailableError, type TaxProvider } from '../provider';
import { commitTaxTransaction, createTaxService, TaxError } from '../taxService';
import { createStripeTaxProvider, type StripeTaxApi } from '../stripeTaxProvider';

useGatewayDatabase();

/** A provider that charges a flat 20% and records what it was asked. */
function fakeProvider(answer: 'standard_rated' | 'not_collecting' | 'down' = 'standard_rated') {
  const calls: Parameters<TaxProvider['calculate']>[0][] = [];
  const synced: string[] = [];
  const provider: TaxProvider = {
    id: 'fake_tax',
    livemode: true,
    async status() {
      return { active: true, headOffice: null, missing: [] };
    },
    async ensureHeadOffice() {},
    async syncRegistration(registration) {
      synced.push(`${registration.country}:${registration.scheme}`);
      return { providerRef: `taxreg_provider_${synced.length}` };
    },
    async calculate(input) {
      calls.push(input);
      if (answer === 'down') throw new TaxProviderUnavailableError('timeout');
      return {
        providerRef: 'taxcalc_provider',
        livemode: true,
        expiresAt: null,
        lineItems: input.lineItems.map((line) => {
          const amountTax =
            answer === 'not_collecting'
              ? 0n
              : line.taxBehavior === 'inclusive'
                ? inclusiveTaxOf(line.amount, 20n)
                : exclusiveTaxOf(line.amount, 20n);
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
                rate_percentage: answer === 'not_collecting' ? null : '20.0',
                taxable_amount: (
                  line.amount - (line.taxBehavior === 'inclusive' ? amountTax : 0n)
                ).toString(),
                amount: amountTax.toString(),
                inclusive: line.taxBehavior === 'inclusive',
                taxability_reason: answer,
              },
            ],
          };
        }),
      };
    },
  };
  return { provider, calls, synced };
}

async function approvedMerchant(provider: TaxProvider) {
  const merchant = await seedMerchant({ environment: 'production', network: 'mainnet' });
  const tax = createTaxService({ db: gatewayDb(), providers: [provider] });
  await tax.updateSettings(merchant, {
    legal_name: 'Example Seller, Inc.',
    head_office: { country: 'US', state: 'DE' },
    default_tax_code: 'txcd_10103000',
  });
  await tax.createRegistration(merchant, { country: 'IE', scheme: 'eu_oss_non_union' });
  const approved = await tax.approve(merchant, { userId: 'owner_1', officialApplication: true });
  return { merchant, tax, approved };
}
const euEvidence = (country: string) => ({
  customer_ref: 'acct_payer',
  evidence: [
    { type: 'billing_address', address: { country } },
    { type: 'payment_method_country', country },
  ],
});

describe('Peable Tax', () => {
  it('approval activates settings and mirrors registrations to the provider', async () => {
    const { provider, synced } = fakeProvider();
    const { approved } = await approvedMerchant(provider);
    expect(approved.settings).toMatchObject({ status: 'active', calculation_account: 'platform' });
    expect(approved.registrations[0]).toMatchObject({
      status: 'active',
      provider_registration_ref: 'taxreg_provider_1',
    });
    expect(synced).toEqual(['IE:eu_oss_non_union']);
  });

  it('a registration needs a provider: a third-party app cannot approve one', async () => {
    const merchant = await seedMerchant({ environment: 'production', network: 'mainnet' });
    const tax = createTaxService({ db: gatewayDb(), providers: [fakeProvider().provider] });
    await tax.updateSettings(merchant, { legal_name: 'X', head_office: { country: 'US' } });
    await tax.createRegistration(merchant, { country: 'GB', scheme: 'standard' });
    await expect(
      tax.approve(merchant, { userId: 'owner', officialApplication: false }),
    ).rejects.toMatchObject({ code: 'approval_requires_provider' });
  });

  it('collects where registered, records not_registered elsewhere, and freezes both', async () => {
    const { provider, calls } = fakeProvider();
    const { merchant, tax } = await approvedMerchant(provider);
    const de = await tax.recordEvidence(merchant, euEvidence('DE'));
    const inclusive = await tax.calculate(
      merchant,
      {
        currency: 'usd',
        customer_location_evidence_id: de.id,
        line_items: [{ reference: 'one_monthly', amount: '2999', tax_behavior: 'inclusive' }],
      },
      { requireActive: true },
    );
    expect(inclusive).toMatchObject({
      collection: 'collect',
      amount_total: '2999',
      tax_amount_inclusive: '500',
      amount_net: '2499',
    });
    expect(inclusive.line_items[0]).toMatchObject({
      tax_code: 'txcd_10103000',
      tax_behavior: 'inclusive',
      amount: '2999',
      amount_tax: '500',
      amount_net: '2499',
    });
    expect(inclusive.line_items[0]?.breakdown[0]).toMatchObject({
      taxable_amount: '2499',
      amount: '500',
    });
    expect(inclusive.line_items[0]).not.toHaveProperty('taxCode');
    expect(typeof inclusive.created).toBe('number');
    expect(typeof inclusive.expires_at).toBe('number');
    expect(calls[0]?.lineItems[0]).toMatchObject({ taxCode: 'txcd_10103000', amount: 2999n });
    expect(await tax.retrieveCalculation(merchant, inclusive.id)).toEqual(inclusive);

    const exclusive = await tax.calculate(
      merchant,
      {
        currency: 'USD',
        customer_location_evidence_id: de.id,
        line_items: [{ reference: 'seat', amount: '1000', tax_behavior: 'exclusive' }],
      },
      { requireActive: true },
    );
    expect(exclusive).toMatchObject({
      amount_total: '1200',
      amount_net: '1000',
      tax_amount_exclusive: '200',
      tax_amount_inclusive: '0',
    });

    const jp = await tax.recordEvidence(merchant, {
      customer_ref: 'acct_payer',
      evidence: [{ type: 'billing_address', address: { country: 'JP' } }],
    });
    const before = calls.length;
    const unregistered = await tax.calculate(
      merchant,
      {
        currency: 'USD',
        customer_location_evidence_id: jp.id,
        line_items: [{ reference: 'one_monthly', amount: '2999', tax_behavior: 'inclusive' }],
      },
      { requireActive: true },
    );
    expect(calls.length).toBe(before);
    expect(unregistered).toMatchObject({
      collection: 'not_registered',
      amount_total: '2999',
      amount_net: '2999',
      registration_id: null,
    });
    expect(unregistered.line_items[0]?.breakdown[0]).toMatchObject({
      taxability_reason: 'not_registered',
      taxable_amount: '0',
      amount: '0',
    });
  });

  it('totals and reverses exactly past the largest JS-safe integer', async () => {
    const { provider } = fakeProvider();
    const { merchant, tax } = await approvedMerchant(provider);
    const jp = await tax.recordEvidence(merchant, {
      customer_ref: 'acct_payer',
      evidence: [{ type: 'billing_address', address: { country: 'JP' } }],
    });
    const largest = String(Number.MAX_SAFE_INTEGER);
    const request = {
      currency: 'USD',
      customer_location_evidence_id: jp.id,
      line_items: [
        { reference: 'a', amount: largest },
        { reference: 'b', amount: largest },
      ],
    };
    const calculation = await tax.calculate(merchant, request, { requireActive: true });
    // 2 × (2^53 − 1): a float would answer 18014398509481980.
    expect(calculation.amount_total).toBe('18014398509481982');
    expect(calculation.amount_net).toBe('18014398509481982');
    // One line past what a provider prices is refused, not rounded.
    await expect(
      tax.calculate(
        merchant,
        { ...request, line_items: [{ reference: 'a', amount: '9007199254740992' }] },
        { requireActive: true },
      ),
    ).rejects.toMatchObject({ code: 'invalid_tax_request' });
    await commitTaxTransaction(gatewayDb(), {
      calculationPublicId: calculation.id,
      reference: 'in_large',
      rail: 'faircoin',
      committedAt: new Date(),
    });
    const sale = must((await tax.listTransactions(merchant, { limit: 1 })).data[0]);
    const reversal = await tax.createReversal(merchant, sale.id, {
      reference: 'refund_large',
      amount: '9007199254740992',
    });
    // 2^53, half of it per line: a float could not tell it from 2^53 + 1.
    expect(reversal.reversal).toMatchObject({
      amount_total: '-9007199254740992',
      amount_net: '-9007199254740992',
      tax_amount: '0',
    });
    expect(reversal.reversal?.line_items.map((line) => line.amount)).toEqual([
      '-4503599627370496',
      '-4503599627370496',
    ]);
  });

  it('fails closed when the provider is down or disagrees about the registration', async () => {
    for (const [answer, code] of [
      ['down', 'tax_calculation_unavailable'],
      ['not_collecting', 'tax_provider_registration_mismatch'],
    ] as const) {
      const { merchant, tax } = await approvedMerchant(fakeProvider(answer).provider);
      const evidence = await tax.recordEvidence(merchant, euEvidence('FR'));
      await expect(
        tax.calculate(
          merchant,
          {
            currency: 'USD',
            customer_location_evidence_id: evidence.id,
            line_items: [{ reference: 'p', amount: '500' }],
          },
          { requireActive: true },
        ),
      ).rejects.toMatchObject({ code });
    }
  });

  it('refuses to price a sale before approval or on insufficient evidence', async () => {
    const merchant = await seedMerchant({ environment: 'production', network: 'mainnet' });
    const tax = createTaxService({ db: gatewayDb(), providers: [fakeProvider().provider] });
    const one = await tax.recordEvidence(merchant, {
      customer_ref: 'c',
      evidence: [{ type: 'billing_address', address: { country: 'DE' } }],
    });
    const request = {
      currency: 'USD',
      customer_location_evidence_id: one.id,
      line_items: [{ reference: 'p', amount: '500' }],
    };
    await expect(tax.calculate(merchant, request, { requireActive: true })).rejects.toMatchObject({
      code: 'tax_settings_not_active',
    });
    await expect(tax.calculate(merchant, request, { requireActive: false })).rejects.toBeInstanceOf(
      TaxError,
    );
  });

  it('commits a FairCoin sale to the report and nets its reversals', async () => {
    const { provider } = fakeProvider();
    const { merchant, tax } = await approvedMerchant(provider);
    const evidence = await tax.recordEvidence(merchant, euEvidence('NL'));
    // Exclusive: the listed price is the net; the payer pays price plus tax.
    const calculation = await tax.calculate(
      merchant,
      {
        currency: 'USD',
        customer_location_evidence_id: evidence.id,
        line_items: [{ reference: 'one_monthly', amount: '1000', tax_behavior: 'exclusive' }],
      },
      { requireActive: true },
    );
    expect(calculation).toMatchObject({ amount_net: '1000', amount_total: '1200' });

    await commitTaxTransaction(gatewayDb(), {
      calculationPublicId: calculation.id,
      reference: 'in_fair_1',
      rail: 'faircoin',
      committedAt: new Date(),
    });
    // Idempotent: the same payment observed twice is one transaction.
    await commitTaxTransaction(gatewayDb(), {
      calculationPublicId: calculation.id,
      reference: 'in_fair_1',
      rail: 'faircoin',
      committedAt: new Date(),
    });
    // Unix seconds, parsed from the query string by the route (`taxReportQuery`).
    const window = {
      from: Math.floor(Date.now() / 1000) - 3600,
      to: Math.floor(Date.now() / 1000) + 3600,
    };
    const list = await tax.listTransactions(merchant, { limit: 100 });
    expect(list.data).toHaveLength(1);
    const report = await tax.report(merchant, window);
    expect(report.rows).toEqual([
      expect.objectContaining({
        country: 'NL',
        scheme: 'eu_oss_non_union',
        collection: 'collect',
        rate_percentage: '20.0',
        transactions: 1,
        taxable_amount: '1000',
        tax_amount: '200',
      }),
    ]);
    // A FairCoin refund from the seller's wallet: reversed in part, by its
    // reference once, then the rest; the report nets both.
    const sale = must(list.data[0]);
    const half = await tax.createReversal(merchant, sale.id, {
      reference: 'refund_1',
      amount: '600',
    });
    expect(half).toMatchObject({
      type: 'reversal',
      reversal_of: sale.id,
      reversal: { amount_total: '-600', amount_net: '-500', tax_amount: '-100' },
    });
    // The reversal's lines are the wire's own shape, scaled: no unscaled
    // original amounts and no second spelling beside them.
    const reversedLine = must(half.reversal?.line_items[0]);
    expect(reversedLine).toMatchObject({ amount: '-500', amount_tax: '-100', amount_net: '-500' });
    expect(reversedLine).not.toHaveProperty('amountTax');
    expect(reversedLine.breakdown[0]).toMatchObject({ taxable_amount: '-500', amount: '-100' });
    expect(reversedLine.breakdown[0]).not.toHaveProperty('taxableAmount');
    expect(
      await tax.createReversal(merchant, sale.id, { reference: 'refund_1', amount: '600' }),
    ).toMatchObject({ id: half.id });
    await tax.createReversal(merchant, sale.id, { reference: 'refund_2' });
    expect((await tax.report(merchant, window)).rows).toEqual([
      expect.objectContaining({
        transactions: 1,
        reversals: 2,
        taxable_amount: '0',
        tax_amount: '0',
      }),
    ]);
  });
});

/** A merchant with active settings and no registration, refusing unregistered sales in `refuseIn`. */
async function refusingMerchant(provider: TaxProvider, refuseIn: string[], oss = false) {
  const merchant = await seedMerchant({ environment: 'production', network: 'mainnet' });
  const tax = createTaxService({ db: gatewayDb(), providers: [provider] });
  await tax.updateSettings(merchant, {
    legal_name: 'Example Seller, Inc.',
    head_office: { country: 'US', state: 'DE' },
    unregistered_consumer_sales: { refuse_in: refuseIn },
  });
  if (oss) await tax.createRegistration(merchant, { country: 'IE', scheme: 'eu_oss_union' });
  await tax.approve(merchant, { userId: 'owner_1', officialApplication: true });
  return { merchant, tax };
}

describe('unregistered consumer sales (ADR 0027 D9)', () => {
  const sale = (evidenceId: string, taxCode?: string) => ({
    currency: 'EUR',
    customer_location_evidence_id: evidenceId,
    line_items: [{ reference: 'pack', amount: '1000', ...(taxCode ? { tax_code: taxCode } : {}) }],
  });

  it('is an empty list by default; an edit keeps each entry once and returns settings to draft', async () => {
    const { provider } = fakeProvider();
    const { merchant, tax, approved } = await approvedMerchant(provider);
    expect(approved.settings.unregistered_consumer_sales).toEqual({ refuse_in: [] });
    const edited = await tax.updateSettings(merchant, {
      unregistered_consumer_sales: { refuse_in: ['EU', 'GB', 'EU'] },
    });
    expect(edited).toMatchObject({
      status: 'draft',
      unregistered_consumer_sales: { refuse_in: ['EU', 'GB'] },
    });
    // Other edits leave the list alone.
    const renamed = await tax.updateSettings(merchant, { legal_name: 'Renamed Inc.' });
    expect(renamed.unregistered_consumer_sales.refuse_in).toEqual(['EU', 'GB']);
    for (const wrong of ['de', 'EUR', 'E1', ''])
      await expect(
        tax.updateSettings(merchant, { unregistered_consumer_sales: { refuse_in: [wrong] } }),
      ).rejects.toMatchObject({ code: 'invalid_tax_request' });
  });

  it('refuses an EU consumer sale when EU is listed and no registration covers it', async () => {
    const { provider, calls } = fakeProvider();
    const { merchant, tax } = await refusingMerchant(provider, ['EU']);
    const de = await tax.recordEvidence(merchant, euEvidence('DE'));
    const refused = await tax
      .calculate(merchant, sale(de.id), { requireActive: true })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TaxError);
    expect(refused).toMatchObject({ code: 'tax_registration_required', status: 400 });
    expect(calls).toHaveLength(0);
    // Outside the list it is the usual uncovered sale: zero tax, recorded.
    const us = await tax.recordEvidence(merchant, {
      customer_ref: 'acct_payer',
      evidence: [{ type: 'billing_address', address: { country: 'CH' } }],
    });
    const priced = await tax.calculate(merchant, sale(us.id), { requireActive: true });
    expect(priced).toMatchObject({ collection: 'not_registered', amount_total: '1000' });
    // A nontaxable product needs no registration anywhere.
    const free = await tax.calculate(merchant, sale(de.id, 'txcd_00000000'), {
      requireActive: true,
    });
    expect(free.collection).toBe('nontaxable');
  });

  it('allows the sale where an OSS registration covers the buyer', async () => {
    const { provider, calls } = fakeProvider();
    const { merchant, tax } = await refusingMerchant(provider, ['EU'], true);
    const fr = await tax.recordEvidence(merchant, euEvidence('FR'));
    const priced = await tax.calculate(merchant, sale(fr.id), { requireActive: true });
    expect(priced).toMatchObject({ collection: 'collect', tax_amount_exclusive: '200' });
    expect(calls).toHaveLength(1);
    expect(
      await tax.unregisteredSaleRefusal(merchant, {
        evidence: [{ type: 'ip_address', ip_address: '198.51.100.7', country: 'FR' }],
        taxCodes: [null],
      }),
    ).toBeNull();
  });

  it('allows everything when the list is empty', async () => {
    const { provider } = fakeProvider();
    const { merchant, tax } = await refusingMerchant(provider, []);
    const de = await tax.recordEvidence(merchant, euEvidence('DE'));
    const priced = await tax.calculate(merchant, sale(de.id), { requireActive: true });
    expect(priced.collection).toBe('not_registered');
    expect(
      await tax.unregisteredSaleRefusal(merchant, { evidence: [], taxCodes: [null] }),
    ).toBeNull();
  });

  it('a country entry refuses that country only', async () => {
    const { provider } = fakeProvider();
    const { merchant, tax } = await refusingMerchant(provider, ['GB']);
    const gb = await tax.recordEvidence(merchant, euEvidence('GB'));
    await expect(
      tax.calculate(merchant, sale(gb.id), { requireActive: true }),
    ).rejects.toMatchObject({ code: 'tax_registration_required' });
    const de = await tax.recordEvidence(merchant, euEvidence('DE'));
    expect((await tax.calculate(merchant, sale(de.id), { requireActive: true })).collection).toBe(
      'not_registered',
    );
  });

  it('places a buyer for the selling rule by the declared country, else what the evidence agrees on', async () => {
    const { provider } = fakeProvider();
    const merchant = await seedMerchant({ environment: 'production', network: 'mainnet' });
    const tax = createTaxService({ db: gatewayDb(), providers: [provider] });
    // Never approved: a refusal narrows what can be sold, so it holds as stored.
    await tax.updateSettings(merchant, { unregistered_consumer_sales: { refuse_in: ['EU'] } });
    const ip = (country: string) => ({
      type: 'ip_address' as const,
      ip_address: '198.51.100.7',
      country,
    });
    const billing = (country: string) => ({
      type: 'billing_address' as const,
      address: { country },
    });
    const refusal = (evidence: unknown[], taxCodes: (string | null)[] = [null]) =>
      tax.unregisteredSaleRefusal(merchant, { evidence, taxCodes });
    // One kind of EU evidence is too thin to TAX, but it still places the buyer.
    expect(await refusal([ip('DE')])).toEqual({ country: 'DE', placedBy: 'other' });
    expect(await refusal([billing('FR'), ip('US')])).toEqual({
      country: 'FR',
      placedBy: 'billing_address',
    });
    expect(await refusal([billing('US'), ip('DE')])).toBeNull();
    // Nothing places the buyer: a merchant that refuses somewhere refuses.
    expect(await refusal([])).toEqual({ country: null, placedBy: null });
    expect(await refusal([ip('DE'), { type: 'payment_method_country', country: 'US' }])).toEqual({
      country: null,
      placedBy: null,
    });
    // Nontaxable lines need no registration.
    expect(await refusal([ip('DE')], ['txcd_00000000'])).toBeNull();
  });
});

describe('Stripe Tax provider', () => {
  it('asks the Calculation API with a billing address and maps the breakdown', async () => {
    let sent: Record<string, unknown> | undefined;
    const api = {
      calculations: {
        create: async (params: Record<string, unknown>) => {
          sent = params;
          return {
            id: 'taxcalc_1',
            currency: 'usd',
            livemode: false,
            expires_at: 1_900_000_000,
            line_items: {
              has_more: false,
              data: [
                {
                  reference: 'p',
                  amount: 1000,
                  amount_tax: 89,
                  tax_behavior: 'exclusive',
                  tax_breakdown: [
                    {
                      amount: 89,
                      taxable_amount: 1000,
                      taxability_reason: 'standard_rated',
                      jurisdiction: {
                        country: 'US',
                        state: 'NY',
                        level: 'state',
                        display_name: 'New York',
                      },
                      tax_rate_details: { tax_type: 'sales_tax', percentage_decimal: '8.875' },
                    },
                  ],
                },
              ],
            },
          };
        },
      },
      registrations: {},
      settings: {},
    } as unknown as StripeTaxApi;
    const provider = createStripeTaxProvider(api, false);
    const result = await provider.calculate({
      currency: 'USD',
      customer: { country: 'US', state: 'NY', postal_code: '10001' },
      shipFrom: null,
      lineItems: [
        {
          reference: 'p',
          amount: 1000n,
          quantity: 1,
          taxCode: 'txcd_10103000',
          taxBehavior: 'exclusive',
        },
      ],
      idempotencyKey: 'k',
    });
    expect(sent).toMatchObject({
      currency: 'usd',
      customer_details: {
        address: { country: 'US', state: 'NY', postal_code: '10001' },
        address_source: 'billing',
      },
      line_items: [{ amount: 1000, tax_code: 'txcd_10103000', tax_behavior: 'exclusive' }],
    });
    expect(result.lineItems[0]).toMatchObject({
      amount: 1000n,
      amountTax: 89n,
      breakdown: [
        {
          state: 'NY',
          rate_percentage: '8.875',
          taxable_amount: '1000',
          amount: '89',
          taxability_reason: 'standard_rated',
        },
      ],
    });
  });
});
