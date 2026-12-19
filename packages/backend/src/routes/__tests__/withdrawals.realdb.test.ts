/**
 * The EU right of withdrawal (ADR 0027 D9) over HTTP, against a real Postgres,
 * with the billing engine suite's recording fake card provider, its fake
 * Peable Tax provider and test clocks driving time.
 *
 * Pinned: the immediate-performance consent a session asks for (unticked,
 * required at confirm, recorded with its time and terms version, copied onto
 * the payment and the subscription at completion); a subscription withdrawn
 * within 14 days — cancelled now, its first payment refunded pro rata with the
 * consent and in full without it, the credit note and its tax reversal, the
 * events, one refund under a repeat; the window closing; the portal's
 * Withdraw; and a one-time purchase — refunded in full with its tax reversed
 * without the consent, refused with it.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  spyOn,
  test,
} from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import type { WebhookEventType } from '@peable.to/shared-types';
import type { ProviderMode, ProviderPaymentResult } from '../../services/providers/provider';

setDefaultTimeout(30_000);

// ---- The fake card provider -------------------------------------------------------

const payments = new Map<string, ProviderPaymentResult & { amount: string }>();
/** How the next confirms answer, consumed in order; `succeed` when empty. */
const confirmPlan: ('succeed' | 'decline' | 'action')[] = [];
const providerCalls: string[] = [];
/** Every refund call's provider idempotency key, in order. */
const refundKeys: string[] = [];
/** The next refund calls that find the provider down, consumed in order. */
let refundOutages = 0;
let counter = 0;

function fakeCardProvider(mode: ProviderMode) {
  return {
    id: 'stripe' as const,
    createPayment: async (request: {
      intentId: string;
      amount: { amount: string };
      paymentMethodObjectId?: string;
    }) => {
      providerCalls.push(`${mode}:createPayment:${request.amount.amount}`);
      const id = `pi_fake_${++counter}`;
      const result = {
        providerObjectId: id,
        status: request.paymentMethodObjectId
          ? ('requires_confirmation' as const)
          : ('requires_payment_method' as const),
        clientAction: { kind: 'client_secret' as const, value: `${id}_secret` },
        amount: request.amount.amount,
      };
      payments.set(id, result);
      return result;
    },
    confirm: async (request: { providerObjectId: string }) => {
      const outcome = confirmPlan.shift() ?? 'succeed';
      providerCalls.push(`${mode}:confirm:${outcome}`);
      const stored = payments.get(request.providerObjectId);
      if (!stored) throw new Error('no such fake payment');
      const result =
        outcome === 'succeed'
          ? {
              ...stored,
              status: 'succeeded' as const,
              chargeObjectId: `ch_${request.providerObjectId}`,
            }
          : outcome === 'action'
            ? { ...stored, status: 'requires_action' as const }
            : {
                ...stored,
                status: 'requires_payment_method' as const,
                lastPaymentError: {
                  type: 'card_error' as const,
                  code: 'card_declined',
                  declineCode: 'insufficient_funds',
                },
              };
      payments.set(request.providerObjectId, result);
      return result;
    },
    capture: async () => {
      throw new Error('not used');
    },
    cancel: async (request: { providerObjectId: string }) => {
      providerCalls.push(`${mode}:cancel`);
      const stored = payments.get(request.providerObjectId);
      const result = {
        ...(stored ?? { providerObjectId: request.providerObjectId, amount: '0' }),
        status: 'canceled' as const,
      };
      payments.set(request.providerObjectId, result);
      return result;
    },
    refund: async (request: { amount: { amount: string }; idempotencyKey: string }) => {
      providerCalls.push(`${mode}:refund:${request.amount.amount}`);
      refundKeys.push(request.idempotencyKey);
      if (refundOutages > 0) {
        refundOutages -= 1;
        const { ProviderError } = await import('../../services/providers/provider');
        throw new ProviderError({
          provider: 'stripe',
          stage: 'refund',
          message: 'the acquirer is down',
          retryable: true,
        });
      }
      return { providerObjectId: `re_fake_${++counter}`, state: 'succeeded' as const };
    },
    getStatus: async (id: string) => {
      const stored = payments.get(id);
      if (!stored) throw new Error(`no payment ${id}`);
      return stored;
    },
    verifyEvent: async () => {
      throw new Error('not used');
    },
    createCustomer: async () => ({ providerObjectId: `cus_fake_${++counter}` }),
  };
}

const fakes = { test: fakeCardProvider('test'), live: fakeCardProvider('live') };
const realRegistry = await import('../../services/providers/registry');
const { resolveProvider: realResolveProvider, resolveCardProvider: realResolveCardProvider } =
  realRegistry;
// Module mocks outlive the file in a bun run, so the fakes answer only while
// this suite runs; every other suite sees the real registry.
let useFakes = false;
mock.module('../../services/providers/registry', () => ({
  ...realRegistry,
  resolveProvider: (id: 'stripe', mode: ProviderMode) =>
    useFakes ? fakes[mode] : realResolveProvider(id, mode),
  resolveCardProvider: (mode: ProviderMode) =>
    useFakes ? fakes[mode] : realResolveCardProvider(mode),
}));

const { setStripeModes, stripeModeFixture } = await import('../../__tests__/helpers/stripeModes');
const { createGateway } = await import('../../server');
const { gatewayDb, seedMerchant, storedEvents, useGatewayDatabase } = await import(
  '../../__tests__/helpers/gatewayTestDatabase'
);
const { must } = await import('../../__tests__/helpers/must');
const { exclusiveTaxOf, inclusiveTaxOf } = await import('../../__tests__/helpers/fakeTax');
const { registerPaymentMethod } = await import('../../db/customers/paymentMethodRepository');
const { findCustomerForMerchant } = await import('../../db/customers/customerRepository');
const { createTaxService } = await import('../../services/tax/taxService');
const { applyProviderPaymentResult } = await import('../../services/intentReconciliation');
const { findIntentForMerchant } = await import('../../db/payments/paymentIntentRepository');
const { checkoutSessions, immediatePerformanceConsents, taxTransactions, withdrawals } =
  await import('../../db/schema');
const { eq } = await import('drizzle-orm');
type MerchantRow = import('../../db/merchants/merchantRepository').MerchantRow;
type TaxProvider = import('../../services/tax/provider').TaxProvider;

// ---- The fake tax provider ----------------------------------------------------------

const taxProvider: TaxProvider = {
  id: 'fake_tax',
  livemode: false,
  async status() {
    return { active: true, headOffice: null, missing: [] };
  },
  async ensureHeadOffice() {},
  async syncRegistration() {
    return { providerRef: 'taxreg_fake' };
  },
  async calculate(input) {
    return {
      providerRef: 'taxcalc_fake',
      livemode: false,
      expiresAt: null,
      lineItems: input.lineItems.map((line) => {
        const amountTax =
          line.taxBehavior === 'inclusive'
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
              rate_percentage: '20.0',
              taxable_amount: line.amount.toString(),
              amount: amountTax.toString(),
              inclusive: line.taxBehavior === 'inclusive',
              taxability_reason: 'standard_rated',
            },
          ],
        };
      }),
    };
  },
};

// ---- The gateway -------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: wire JSON read by many assertions
type Json = Record<string, any>;
let appId = 'app_withdrawal';
let baseUrl = '';
let gateway: ReturnType<typeof createGateway> | undefined;
let merchant: MerchantRow;
let restoreModes: () => void = () => undefined;

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId,
    appName: 'billing',
    credentialId: 'c',
    ownerAccountId: 'owner',
    environment: 'development',
    tier: 'internal',
    authority: 'first_party',
  };
  next();
};

useGatewayDatabase();

beforeAll(() => {
  useFakes = true;
  restoreModes = setStripeModes({ test: stripeModeFixture('test') });
  const tax = createTaxService({ db: gatewayDb(), providers: [taxProvider] });
  gateway = createGateway({
    requireMerchant: stubRequireMerchant,
    optionalServiceAuth: (_req, _res, next) => next(),
    publicRateLimit: (_req, _res, next) => next(),
    taxService: tax,
  });
  gateway.httpServer.listen(0);
  baseUrl = `http://127.0.0.1:${(gateway.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  useFakes = false;
  gateway?.httpServer.close();
  gateway?.watcher.stop();
  restoreModes();
});

beforeEach(async () => {
  appId = `app_wd_${++counter}`;
  merchant = await seedMerchant({ oxyAppId: appId, environment: 'development', firstParty: true });
  confirmPlan.length = 0;
});

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text ? (JSON.parse(text) as Json) : {} };
}

async function ok(method: string, path: string, body?: unknown): Promise<Json> {
  const answer = await call(method, path, body);
  if (answer.status !== 200 && answer.status !== 201) {
    throw new Error(`${method} ${path} → ${answer.status} ${JSON.stringify(answer.json)}`);
  }
  return answer.json;
}

const DAY = 86_400;
const T0 = Date.UTC(2027, 0, 15, 12) / 1000;

async function clock(at = T0): Promise<Json> {
  return ok('POST', '/v1/test_helpers/test_clocks', { frozen_time: at, name: 'withdrawal' });
}

async function advance(clockId: string, to: number): Promise<Json> {
  const advanced = await ok('POST', `/v1/test_helpers/test_clocks/${clockId}/advance`, {
    frozen_time: to,
  });
  expect(advanced.status).toBe('ready');
  return advanced;
}

async function eventTypes(): Promise<WebhookEventType[]> {
  return (await storedEvents({ merchantId: merchant.id })).map(({ row }) => row.type);
}

/** Approve Peable Tax for the merchant, registered in Ireland. */
async function approveTax(): Promise<void> {
  const tax = createTaxService({ db: gatewayDb(), providers: [taxProvider] });
  await tax.updateSettings(merchant, {
    legal_name: 'Seller Ltd',
    head_office: { country: 'IE' },
    default_tax_code: 'txcd_10103000',
    default_tax_behavior: 'exclusive',
  });
  await tax.createRegistration(merchant, { country: 'IE', scheme: 'standard' });
  await tax.approve(merchant, { userId: 'owner', officialApplication: true });
}

/** A customer in Ireland, on `clockId`, with a saved card as its default unless `card: false`. */
async function customer(clockId: string | null, options: { card?: boolean } = {}): Promise<Json> {
  const created = await ok('POST', '/v1/customers', {
    email: 'payer@example.test',
    name: 'Payer',
    address: { country: 'IE', line1: '1 Main St', city: 'Dublin', postal_code: 'D01' },
    ...(clockId ? { test_clock: clockId } : {}),
  });
  if (options.card === false) return created;
  const row = must(await findCustomerForMerchant(gatewayDb(), created.id, merchant.id));
  const { row: method } = await registerPaymentMethod(gatewayDb(), {
    publicId: `pm_${counter++}wd${Date.now()}`,
    merchantId: merchant.id,
    customerId: row.id,
    card: {
      brand: 'visa',
      last4: '4242',
      exp_month: 12,
      exp_year: 2030,
      country: 'IE',
      funding: 'credit',
    },
    billingDetails: { address: null, email: null, name: null, phone: null },
    provider: 'stripe',
    providerObjectId: `pm_provider_${++counter}`,
  });
  return ok('POST', `/v1/customers/${created.id}`, {
    invoice_settings: { default_payment_method: method.publicId },
  });
}

async function monthly(unitAmount: string): Promise<Json> {
  const product = await ok('POST', '/v1/products', { name: `Plus ${unitAmount}` });
  return ok('POST', '/v1/prices', {
    product: product.id,
    currency: 'EUR',
    unit_amount: unitAmount,
    recurring: { interval: 'month' },
  });
}

async function session(body: Json): Promise<Json> {
  const created = await call('POST', '/v1/checkout_sessions', body);
  if (created.status !== 201) {
    throw new Error(`session → ${created.status} ${JSON.stringify(created.json)}`);
  }
  return created.json;
}

const payer = (cs: Json, suffix: string, body?: unknown) =>
  fetch(`${baseUrl}/v1/checkout_sessions/${cs.id}/public${suffix}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Peable-Client-Secret': decodeURIComponent(String(cs.url).split('#cs=')[1] ?? ''),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }).then(async (response) => ({
    status: response.status,
    json: (await response.json()) as Json,
  }));

/** The payer confirms by card and the provider says it succeeded. */
async function payByCard(cs: Json): Promise<string> {
  const confirmed = await payer(cs, '/confirm', {});
  if (confirmed.status !== 200) throw new Error(JSON.stringify(confirmed.json));
  const intentId = String(confirmed.json.payment_intent.id ?? confirmed.json.payment_intent);
  const intent = must(await findIntentForMerchant(gatewayDb(), intentId, merchant.id));
  await applyProviderPaymentResult(intent, {
    status: 'succeeded',
    chargeObjectId: `ch_${intent.providerObjectId}`,
  });
  return intentId;
}

const IMMEDIATE = { immediate_performance: { terms_version: 'plus-2026.12' } };

/** A month of Plus bought through checkout on `clockId`, with the payer's immediate-performance request. */
async function subscribedWithConsent(
  clockId: string,
  options: { tax?: boolean } = {},
): Promise<Json> {
  const buyer = await customer(clockId, { card: false });
  const plan = await monthly('1000');
  const cs = await session({
    mode: 'subscription',
    customer: buyer.id,
    success_url: 'https://shop.example/done',
    line_items: [{ price: plan.id, quantity: 1 }],
    consent_collection: IMMEDIATE,
    ...(options.tax ? { automatic_tax: { enabled: true } } : {}),
  });
  const accepted = await payer(cs, '', {
    consent: { immediate_performance: 'accepted' },
    ...(options.tax
      ? {
          customer_details: {
            name: 'Payer',
            address: { country: 'IE', line1: '1 Main St', city: 'Dublin', postal_code: 'D01' },
          },
        }
      : {}),
  });
  expect(accepted.status).toBe(200);
  await payByCard(cs);
  const [sub] = (await ok('GET', `/v1/subscriptions?customer=${buyer.id}&status=all`))
    .data as Json[];
  return { cs, sub: must(sub), buyer };
}

const refundsOf = () => providerCalls.filter((entry) => entry.includes(':refund:'));

describe('immediate-performance consent on a Checkout Session', () => {
  test('asked unticked, required at confirm, recorded with its time and terms version', async () => {
    const buyer = await customer(null, { card: false });
    const plan = await monthly('1000');
    const cs = await session({
      mode: 'subscription',
      customer: buyer.id,
      success_url: 'https://shop.example/done',
      line_items: [{ price: plan.id, quantity: 1 }],
      consent_collection: IMMEDIATE,
    });
    expect(cs.consent_collection).toEqual({
      terms_of_service: 'none',
      immediate_performance: { terms_version: 'plus-2026.12' },
    });
    expect(cs.consent).toBeNull();

    const refused = await payer(cs, '/confirm', {});
    expect(refused.status).toBe(400);
    expect(refused.json.error).toMatchObject({
      code: 'parameter_missing',
      param: 'consent[immediate_performance]',
    });

    const before = Math.floor(Date.now() / 1000);
    const accepted = await payer(cs, '', { consent: { immediate_performance: 'accepted' } });
    expect(accepted.status).toBe(200);
    expect(accepted.json.consent.terms_of_service).toBeNull();
    expect(accepted.json.consent.immediate_performance.terms_version).toBe('plus-2026.12');
    expect(accepted.json.consent.immediate_performance.accepted_at).toBeGreaterThanOrEqual(before);
    const merchantView = await ok('GET', `/v1/checkout_sessions/${cs.id}`);
    expect(merchantView.consent).toEqual(accepted.json.consent);
  });

  test('a session that does not ask refuses the consent; setup mode cannot ask', async () => {
    const plan = await monthly('500');
    const cs = await session({
      mode: 'subscription',
      customer: (await customer(null, { card: false })).id,
      success_url: 'https://shop.example/done',
      line_items: [{ price: plan.id, quantity: 1 }],
    });
    expect(cs.consent_collection).toBeNull();
    const unknown = await payer(cs, '', { consent: { immediate_performance: 'accepted' } });
    expect(unknown.status).toBe(400);
    expect(unknown.json.error).toMatchObject({
      code: 'parameter_unknown',
      param: 'consent[immediate_performance]',
    });
    const setup = await call('POST', '/v1/checkout_sessions', {
      mode: 'setup',
      currency: 'EUR',
      success_url: 'https://shop.example/done',
      consent_collection: IMMEDIATE,
    });
    expect(setup.status).toBe(400);
    expect(setup.json.error.param).toBe('consent_collection');
    const badVersion = await call('POST', '/v1/checkout_sessions', {
      line_items: [{ price: plan.id, quantity: 1 }],
      mode: 'subscription',
      success_url: 'https://shop.example/done',
      consent_collection: { immediate_performance: { terms_version: 'no spaces' } },
    });
    expect(badVersion.status).toBe(400);
  });

  test('completion copies it onto the payment and the subscription', async () => {
    const tc = await clock();
    const { cs, sub } = await subscribedWithConsent(tc.id);
    const [row] = await gatewayDb()
      .select()
      .from(immediatePerformanceConsents)
      .innerJoin(
        checkoutSessions,
        eq(checkoutSessions.id, immediatePerformanceConsents.checkoutSessionId),
      )
      .where(eq(checkoutSessions.publicId, cs.id));
    const copied = must(row).immediate_performance_consents;
    expect(copied.termsVersion).toBe('plus-2026.12');
    expect(copied.subscriptionId).not.toBeNull();
    const session = must(row).checkout_sessions;
    expect(copied.paymentIntentId).toBe(must(session.paymentIntentId));
    const view = await ok('GET', `/v1/subscriptions/${sub.id}`);
    expect(view.status).toBe('active');
  });
});

describe('withdrawing from a subscription', () => {
  test('within 14 days with immediate performance: cancelled now, refunded pro rata, credited, tax reversed', async () => {
    await approveTax();
    const tc = await clock();
    const { sub } = await subscribedWithConsent(tc.id, { tax: true });
    const first = (await ok('GET', `/v1/invoices?subscription=${sub.id}`)).data[0] as Json;
    expect(first).toMatchObject({ status: 'paid', total: '1200', amount_paid: '1200' });
    // Jan 15 → Feb 15 is 31 days; 3 of them served.
    await advance(tc.id, T0 + 3 * DAY);
    const before = refundsOf().length;

    const withdrawal = await ok('POST', `/v1/subscriptions/${sub.id}/withdraw`, {});
    // 1200 × 3/31 = 116.13 → 116 kept, rounded once; 1084 back.
    expect(withdrawal).toMatchObject({
      object: 'withdrawal',
      subscription: sub.id,
      checkout_session: null,
      invoice: first.id,
      amount: '1084',
      currency: 'EUR',
      immediate_performance: { terms_version: 'plus-2026.12' },
      created: T0 + 3 * DAY,
    });
    expect(withdrawal.id).toMatch(/^wdr_/);
    expect(withdrawal.payment_intent).toBe(first.payment_intent);
    expect(refundsOf().slice(before)).toEqual(['test:refund:1084']);

    const after = await ok('GET', `/v1/subscriptions/${sub.id}`);
    expect(after).toMatchObject({ status: 'canceled', canceled_at: T0 + 3 * DAY });
    // No proration invoice: the credit note gives the money back.
    expect(((await ok('GET', `/v1/invoices?subscription=${sub.id}`)).data as Json[]).length).toBe(
      1,
    );
    const note = await ok('GET', `/v1/credit_notes/${withdrawal.credit_note}`);
    expect(note).toMatchObject({
      invoice: first.id,
      type: 'post_payment',
      total: '1084',
      refund_amount: '1084',
      refund: withdrawal.refund,
      metadata: { withdrawal: withdrawal.id },
    });
    const refund = await ok('GET', `/v1/refunds/${withdrawal.refund}`);
    expect(refund).toMatchObject({
      amount: '1084',
      status: 'succeeded',
      reason: 'requested_by_customer',
      external_ref: withdrawal.id,
    });
    const tax = await gatewayDb()
      .select()
      .from(taxTransactions)
      .where(eq(taxTransactions.merchantId, merchant.id));
    // The invoice's tax is reversed by the credit note, netted into its rows.
    const reversals = Object.fromEntries(
      tax.map((row) => [row.reference, row.reversal?.amount_total ?? null]),
    );
    expect(reversals[first.id]).toBeNull();
    expect(reversals[note.id]).toBe('-1084');

    const types = await eventTypes();
    const deleted = types.indexOf('customer.subscription.deleted');
    expect(deleted).toBeGreaterThan(-1);
    expect(types.indexOf('credit_note.created')).toBeGreaterThan(deleted);
    expect(types.indexOf('refund.created')).toBeGreaterThan(types.indexOf('credit_note.created'));
    expect(types).toContain('charge.refunded');

    // A repeat answers the same withdrawal and moves nothing again.
    const again = await ok('POST', `/v1/subscriptions/${sub.id}/withdraw`, {});
    expect(again).toEqual(withdrawal);
    expect(refundsOf().slice(before)).toEqual(['test:refund:1084']);
    expect(
      (await gatewayDb().select().from(withdrawals).where(eq(withdrawals.merchantId, merchant.id)))
        .length,
    ).toBe(1);
  });

  test('without immediate performance the whole payment comes back', async () => {
    const tc = await clock();
    const buyer = await customer(tc.id);
    const plan = await monthly('1000');
    const sub = await ok('POST', '/v1/subscriptions', {
      customer: buyer.id,
      items: [{ price: plan.id }],
    });
    expect(sub.status).toBe('active');
    await advance(tc.id, T0 + 10 * DAY);
    const withdrawal = await ok('POST', `/v1/subscriptions/${sub.id}/withdraw`, {});
    expect(withdrawal).toMatchObject({ amount: '1000', immediate_performance: null });
    expect(refundsOf()).toContain('test:refund:1000');
    expect((await ok('GET', `/v1/subscriptions/${sub.id}`)).status).toBe('canceled');
  });

  /**
   * The provider is down when the withdrawal commits: the subscription is
   * cancelled, the credit note issued and the withdrawal answered, and its
   * refund waits `pending` — then the refund retrier sends it, under the same
   * provider key, and the withdrawal is complete with nobody asking again.
   */
  test('a refund that failed transiently completes by itself on the retry', async () => {
    const tc = await clock();
    const buyer = await customer(tc.id);
    const plan = await monthly('1000');
    const sub = await ok('POST', '/v1/subscriptions', {
      customer: buyer.id,
      items: [{ price: plan.id }],
    });
    await advance(tc.id, T0 + 2 * DAY);
    const before = refundsOf().length;
    refundOutages = 1;
    const errors = spyOn(console, 'warn').mockImplementation(() => undefined);
    let withdrawal: Json;
    try {
      withdrawal = await ok('POST', `/v1/subscriptions/${sub.id}/withdraw`, {});
    } finally {
      errors.mockRestore();
    }
    expect(withdrawal).toMatchObject({ amount: '1000' });
    expect((await ok('GET', `/v1/subscriptions/${sub.id}`)).status).toBe('canceled');
    expect(await ok('GET', `/v1/refunds/${withdrawal.refund}`)).toMatchObject({
      status: 'pending',
      external_ref: withdrawal.id,
    });

    // The retrier's pass when the retry falls due (injected time).
    const { runRefundRetryPass } = await import('../../services/refunds/refundRetrier');
    expect(await runRefundRetryPass({ now: new Date(Date.now() + 2 * 60_000) })).toBe(1);

    expect(await ok('GET', `/v1/refunds/${withdrawal.refund}`)).toMatchObject({
      status: 'succeeded',
      amount: '1000',
    });
    expect(refundsOf().slice(before)).toEqual(['test:refund:1000', 'test:refund:1000']);
    const keys = refundKeys.slice(-2);
    expect(keys[0]).toBe(keys[1]);
    expect(await eventTypes()).toContain('charge.refunded');
    // A repeat answers the same withdrawal and sends nothing more.
    expect(await ok('POST', `/v1/subscriptions/${sub.id}/withdraw`, {})).toEqual(withdrawal);
    expect(refundsOf().slice(before)).toHaveLength(2);
  });

  test('after 14 days it is refused and nothing changes', async () => {
    const tc = await clock();
    const { sub } = await subscribedWithConsent(tc.id);
    await advance(tc.id, T0 + 14 * DAY);
    const refused = await call('POST', `/v1/subscriptions/${sub.id}/withdraw`, {});
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('withdrawal_window_closed');
    expect((await ok('GET', `/v1/subscriptions/${sub.id}`)).status).toBe('active');
    expect(
      (await gatewayDb().select().from(withdrawals).where(eq(withdrawals.merchantId, merchant.id)))
        .length,
    ).toBe(0);
  });

  test('a subscription nothing was paid on yet is cancelled, not withdrawn from', async () => {
    const tc = await clock();
    const buyer = await customer(tc.id);
    const sub = await ok('POST', '/v1/subscriptions', {
      customer: buyer.id,
      items: [{ price: (await monthly('1000')).id }],
      trial_period_days: 7,
    });
    const refused = await call('POST', `/v1/subscriptions/${sub.id}/withdraw`, {});
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('subscription_unexpected_state');
  });

  test('the portal offers it while the window is open, with any configuration', async () => {
    await ok('POST', '/v1/billing_portal/configurations', {
      features: { subscription_cancel: { enabled: false } },
    });
    const tc = await clock();
    const { sub, buyer } = await subscribedWithConsent(tc.id);
    const portal = await ok('POST', '/v1/billing_portal/sessions', { customer: buyer.id });
    const token = String(portal.url).split('/portal/')[1];
    const view = await ok('GET', `/v1/billing_portal/public/${token}`);
    expect(view.features.subscription_cancel.enabled).toBe(false);
    expect(view.subscriptions[0]).toMatchObject({
      id: sub.id,
      withdrawable_until: T0 + 14 * DAY,
    });
    await advance(tc.id, T0 + 2 * DAY);
    const after = await ok('POST', `/v1/billing_portal/public/${token}/withdraw`, {
      subscription: sub.id,
    });
    expect(after.subscriptions).toEqual([]);
    expect((await ok('GET', `/v1/subscriptions/${sub.id}`)).status).toBe('canceled');
    const [row] = await gatewayDb()
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.merchantId, merchant.id));
    // 1000 × 2/31 = 64.5 → 65 kept (half up); 935 back.
    expect(must(row).amount).toBe('935');
  });

  test('the portal stops offering it once the window closes', async () => {
    const tc = await clock();
    const { sub, buyer } = await subscribedWithConsent(tc.id);
    await advance(tc.id, T0 + 15 * DAY);
    const portal = await ok('POST', '/v1/billing_portal/sessions', { customer: buyer.id });
    const token = String(portal.url).split('/portal/')[1];
    const view = await ok('GET', `/v1/billing_portal/public/${token}`);
    expect(view.subscriptions[0].withdrawable_until).toBeNull();
    const refused = await call('POST', `/v1/billing_portal/public/${token}/withdraw`, {
      subscription: sub.id,
    });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('withdrawal_window_closed');
  });
});

describe('withdrawing from a one-time purchase', () => {
  async function oneTimePrice(amount: string): Promise<Json> {
    const product = await ok('POST', '/v1/products', { name: `Pack ${amount}` });
    return ok('POST', '/v1/prices', { product: product.id, currency: 'EUR', unit_amount: amount });
  }

  test('without immediate performance: the whole payment back and its tax reversed', async () => {
    await approveTax();
    const price = await oneTimePrice('1000');
    const cs = await session({
      success_url: 'https://shop.example/done',
      customer: (await customer(null, { card: false })).id,
      automatic_tax: { enabled: true },
      line_items: [{ price: price.id, quantity: 1 }],
    });
    await payer(cs, '', {
      customer_details: {
        name: 'Payer',
        address: { country: 'IE', line1: '1 Main St', city: 'Dublin', postal_code: 'D01' },
      },
    });
    await payByCard(cs);
    const paid = await ok('GET', `/v1/checkout_sessions/${cs.id}`);
    expect(paid).toMatchObject({
      status: 'complete',
      payment_status: 'paid',
      amount_total: '1200',
    });

    const withdrawal = await ok('POST', `/v1/checkout_sessions/${cs.id}/withdraw`, {});
    expect(withdrawal).toMatchObject({
      checkout_session: cs.id,
      subscription: null,
      invoice: null,
      credit_note: null,
      amount: '1200',
      immediate_performance: null,
    });
    expect(refundsOf()).toContain('test:refund:1200');
    const tax = await gatewayDb()
      .select()
      .from(taxTransactions)
      .where(eq(taxTransactions.merchantId, merchant.id));
    expect(
      Object.fromEntries(tax.map((row) => [row.reference, row.reversal?.amount_total ?? null])),
    ).toEqual({ [cs.id]: null, [withdrawal.id]: '-1200' });
    const again = await ok('POST', `/v1/checkout_sessions/${cs.id}/withdraw`, {});
    expect(again).toEqual(withdrawal);
    expect(refundsOf().filter((entry) => entry === 'test:refund:1200')).toHaveLength(1);
  });

  test('with immediate performance the delivered purchase is not withdrawable', async () => {
    const price = await oneTimePrice('500');
    const cs = await session({
      success_url: 'https://shop.example/done',
      customer: (await customer(null, { card: false })).id,
      line_items: [{ price: price.id, quantity: 1 }],
      consent_collection: IMMEDIATE,
    });
    await payer(cs, '', { consent: { immediate_performance: 'accepted' } });
    await payByCard(cs);
    const refused = await call('POST', `/v1/checkout_sessions/${cs.id}/withdraw`, {});
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('withdrawal_waived');
  });

  test('after 14 days, or on a subscription session, it is refused', async () => {
    const price = await oneTimePrice('500');
    const cs = await session({
      success_url: 'https://shop.example/done',
      customer: (await customer(null, { card: false })).id,
      line_items: [{ price: price.id, quantity: 1 }],
    });
    await payByCard(cs);
    await gatewayDb()
      .update(checkoutSessions)
      .set({ completedAt: new Date(Date.now() - 15 * DAY * 1000) })
      .where(eq(checkoutSessions.publicId, cs.id));
    const late = await call('POST', `/v1/checkout_sessions/${cs.id}/withdraw`, {});
    expect(late.status).toBe(409);
    expect(late.json.error.code).toBe('withdrawal_window_closed');

    const tc = await clock();
    const { cs: subscriptionSession } = await subscribedWithConsent(tc.id);
    const wrong = await call(
      'POST',
      `/v1/checkout_sessions/${subscriptionSession.id}/withdraw`,
      {},
    );
    expect(wrong.status).toBe(400);
  });
});
