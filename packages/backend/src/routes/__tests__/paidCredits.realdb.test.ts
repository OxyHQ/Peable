/**
 * Paid credits (ADR 0027 D6, slice 3) over HTTP, against a real Postgres,
 * with a recording fake card provider behind the registry and test clocks
 * driving time.
 *
 * Pinned: a price's `credit_grant` (validated, shown, fixed); a credit pack
 * sold through Checkout grants amount × quantity ONCE, even when completion
 * is replayed; a session that sells credits gets a customer; a subscription
 * grants per paid period, lapsing at the period's end; a refund voids only
 * the unconsumed part, pro rata (`floor(granted × refunded / paid)`, capped at
 * what is left), and a full refund voids the grant; a credit note voids its
 * line's share once (a note that refunds is not counted twice); every move
 * records `billing.credit_grant.created|updated` in the payment's, refund's or
 * note's transaction.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setDefaultTimeout,
  test,
} from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import type { ProviderMode, ProviderPaymentResult } from '../../services/providers/provider';

setDefaultTimeout(30_000);

// ---- The fake card provider ---------------------------------------------------------

const payments = new Map<string, ProviderPaymentResult & { amount: string }>();
const providerCalls: string[] = [];
let counter = 0;

function fakeCardProvider(mode: ProviderMode) {
  return {
    id: 'stripe' as const,
    createPayment: async (request: {
      intentId: string;
      amount: { amount: string };
      paymentMethodObjectId?: string;
    }) => {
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
      const stored = payments.get(request.providerObjectId);
      if (!stored) throw new Error('no such fake payment');
      const result = {
        ...stored,
        status: 'succeeded' as const,
        chargeObjectId: `ch_${request.providerObjectId}`,
      };
      payments.set(request.providerObjectId, result);
      return result;
    },
    capture: async () => {
      throw new Error('not used');
    },
    cancel: async (request: { providerObjectId: string }) => {
      const stored = payments.get(request.providerObjectId);
      const result = {
        ...(stored ?? { providerObjectId: request.providerObjectId, amount: '0' }),
        status: 'canceled' as const,
      };
      payments.set(request.providerObjectId, result);
      return result;
    },
    refund: async (request: { amount: { amount: string } }) => {
      providerCalls.push(`${mode}:refund:${request.amount.amount}`);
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
const { gatewayDb, POSTGRES_TESTS_ENABLED, seedMerchant, storedEvents, useGatewayDatabase } =
  await import('../../__tests__/helpers/gatewayTestDatabase');
const { must } = await import('../../__tests__/helpers/must');
const { registerPaymentMethod } = await import('../../db/customers/paymentMethodRepository');
const { findCustomerForMerchant } = await import('../../db/customers/customerRepository');
const { applyProviderPaymentResult } = await import('../../services/intentReconciliation');
const { findIntentForMerchant } = await import('../../db/payments/paymentIntentRepository');
const { followIntentForCheckout } = await import('../../services/checkout/completion');
const { creditGrants } = await import('../../db/schema');
const { eq } = await import('drizzle-orm');
type MerchantRow = import('../../db/merchants/merchantRepository').MerchantRow;

// ---- The gateway ----------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: wire JSON read by many assertions
type Json = Record<string, any>;
let appId = 'app_paid_credits';
let baseUrl = '';
let gateway: ReturnType<typeof createGateway> | undefined;
let merchant: MerchantRow;
let restoreModes: () => void = () => undefined;

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId,
    appName: 'paid credits',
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
  gateway = createGateway({
    requireMerchant: stubRequireMerchant,
    optionalServiceAuth: (_req, _res, next) => next(),
    publicRateLimit: (_req, _res, next) => next(),
    rateLimit: (_req, _res, next) => next(),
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
  appId = `app_pc_${++counter}`;
  merchant = await seedMerchant({ oxyAppId: appId, environment: 'development', firstParty: true });
  providerCalls.length = 0;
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
  return ok('POST', '/v1/test_helpers/test_clocks', { frozen_time: at, name: 'credits' });
}

async function advance(clockId: string, to: number): Promise<void> {
  const advanced = await ok('POST', `/v1/test_helpers/test_clocks/${clockId}/advance`, {
    frozen_time: to,
  });
  expect(advanced.status).toBe('ready');
}

/** A customer on `clockId`, with a saved card as its default when `card`. */
async function customer(clockId: string | null, card = true): Promise<Json> {
  const created = await ok('POST', '/v1/customers', {
    email: 'payer@example.test',
    name: 'Payer',
    address: { country: 'IE', line1: '1 Main St', city: 'Dublin', postal_code: 'D01' },
    ...(clockId ? { test_clock: clockId } : {}),
  });
  if (!card) return created;
  const row = must(await findCustomerForMerchant(gatewayDb(), created.id, merchant.id));
  const { row: method } = await registerPaymentMethod(gatewayDb(), {
    publicId: `pm_${counter++}fake${Date.now()}`,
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

async function creditType(): Promise<Json> {
  return ok('POST', '/v1/billing/credit_types', { lookup_key: 'gemies_credit', name: 'Credits' });
}

/** A price that grants `credits` per unit. */
async function creditPrice(
  unitAmount: string,
  credits: string,
  extra: Json = {},
  grant: Json = {},
): Promise<Json> {
  const product = (await ok('POST', '/v1/products', { name: `Pack ${credits}` })).id;
  return ok('POST', '/v1/prices', {
    product,
    currency: 'EUR',
    unit_amount: unitAmount,
    credit_grant: { credit_type: 'gemies_credit', amount: credits, ...grant },
    ...extra,
  });
}

async function grantsOf(customerId: string): Promise<Json[]> {
  const page = await ok('GET', `/v1/billing/credit_grants?customer=${customerId}&limit=100`);
  return (page.data as Json[]).slice().reverse();
}

async function balance(customerId: string, type: string): Promise<[string, string]> {
  const summary = await ok(
    'GET',
    `/v1/billing/credit_balance_summary?customer=${customerId}&credit_type=${type}`,
  );
  const only = must(summary.balances[0]) as Json;
  return [only.available_balance, only.ledger_balance];
}

let turns = 0;
/** Consume `amount` credits: reserve, then settle all of it. */
async function consume(customerId: string, type: string, amount: string): Promise<void> {
  turns += 1;
  const held = await ok('POST', '/v1/billing/credit_reservations', {
    customer: customerId,
    credit_type: type,
    amount,
    idempotency_key: `turn_${turns}`,
  });
  await ok('POST', `/v1/billing/credit_reservations/${held.id}/settle`, { amount });
}

/** The `billing.credit_grant.*` events, oldest first, as `type previous_attributes`. */
async function grantEvents(): Promise<Json[]> {
  const events = await storedEvents({ merchantId: merchant.id });
  return events
    .filter(({ row }) => row.type.startsWith('billing.credit_grant.'))
    .map(({ row, event }) => ({
      type: row.type,
      id: (event.data.object as Json).id,
      previous: event.data.previous_attributes ?? null,
    }));
}

const secretOf = (cs: Json) => decodeURIComponent(String(cs.url).split('#cs=')[1] ?? '');

/** The payer confirms and the card payment succeeds; answers the intent. */
async function payCheckout(cs: Json) {
  const confirmed = await fetch(`${baseUrl}/v1/checkout_sessions/${cs.id}/public/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Peable-Client-Secret': secretOf(cs) },
    body: '{}',
  }).then(async (response) => ({ status: response.status, json: (await response.json()) as Json }));
  expect(confirmed.status).toBe(200);
  const intentId = confirmed.json.payment_intent.id ?? confirmed.json.payment_intent;
  const intent = must(await findIntentForMerchant(gatewayDb(), intentId, merchant.id));
  await applyProviderPaymentResult(intent, {
    status: 'succeeded',
    chargeObjectId: `ch_${intent.providerObjectId}`,
  });
  return must(await findIntentForMerchant(gatewayDb(), intentId, merchant.id));
}

async function refund(intentId: string, amount: string): Promise<Json> {
  turns += 1;
  return ok('POST', '/v1/refunds', {
    payment_intent: intentId,
    external_ref: `order_refund_${turns}`,
    amount,
  });
}

describe.skipIf(!POSTGRES_TESTS_ENABLED)('a price grants credits (ADR 0027 D6)', () => {
  test('credit_grant is shown, fixed at creation, and refused where a unit has no fixed worth', async () => {
    const type = await creditType();
    const pack = await creditPrice(
      '500',
      '1000',
      {},
      {
        category: 'promotional',
        expires_after: { interval: 'month', interval_count: 6 },
        priority: 10,
      },
    );
    expect(pack.credit_grant).toEqual({
      credit_type: type.id,
      amount: '1000',
      category: 'promotional',
      expires_after: { interval: 'month', interval_count: 6 },
      priority: 10,
    });
    expect((await ok('GET', `/v1/prices/${pack.id}`)).credit_grant).toEqual(pack.credit_grant);
    const plain = await ok('POST', '/v1/prices', {
      product: pack.product,
      currency: 'EUR',
      unit_amount: '100',
    });
    expect(plain.credit_grant).toBeNull();
    // Not a field an update knows.
    expect(
      (await call('POST', `/v1/prices/${pack.id}`, { credit_grant: { amount: '1' } })).status,
    ).toBe(400);

    const tiered = await call('POST', '/v1/prices', {
      product: pack.product,
      currency: 'EUR',
      billing_scheme: 'tiered',
      tiers_mode: 'volume',
      tiers: [{ up_to: 'inf', unit_amount: '100' }],
      credit_grant: { credit_type: type.id, amount: '10' },
    });
    expect(tiered.status).toBe(400);
    expect(JSON.stringify(tiered.json)).toContain('a tiered price cannot grant credits');
    const meter = await ok('POST', '/v1/billing/meters', {
      display_name: 'Tokens',
      event_name: 'tokens',
      default_aggregation: { formula: 'sum' },
    });
    const metered = await call('POST', '/v1/prices', {
      product: pack.product,
      currency: 'EUR',
      unit_amount: '1',
      recurring: { interval: 'month', usage_type: 'metered', meter: meter.id },
      credit_grant: { credit_type: type.id, amount: '10' },
    });
    expect(metered.status).toBe(400);
    expect(JSON.stringify(metered.json)).toContain('a metered price cannot grant credits');
    const unknown = await call('POST', '/v1/prices', {
      product: pack.product,
      currency: 'EUR',
      unit_amount: '1',
      credit_grant: { credit_type: 'no_such_credit', amount: '10' },
    });
    expect([unknown.status, unknown.json.error?.code, unknown.json.error?.param]).toEqual([
      400,
      'resource_missing',
      'credit_grant[credit_type]',
    ]);
    const zero = await call('POST', '/v1/prices', {
      product: pack.product,
      currency: 'EUR',
      unit_amount: '1',
      credit_grant: { credit_type: type.id, amount: '0' },
    });
    expect(zero.status).toBe(400);
  });

  test('a credit pack sold through Checkout grants amount × quantity once, even when completion is replayed', async () => {
    const type = await creditType();
    const pack = await creditPrice('500', '1000');
    const buyer = await customer(null, false);
    const cs = await ok('POST', '/v1/checkout_sessions', {
      customer: buyer.id,
      success_url: 'https://shop.example/done',
      line_items: [{ price: pack.id, quantity: 2 }],
    });
    const intent = await payCheckout(cs);
    const [grant, ...rest] = await grantsOf(buyer.id);
    expect(rest).toEqual([]);
    const line = (await ok('GET', `/v1/checkout_sessions/${cs.id}/line_items`)).data[0];
    expect(grant).toMatchObject({
      amount: '2000',
      category: 'paid',
      credit_type: type.id,
      expires_at: null,
      priority: 50,
      voided_at: null,
      amount_voided: '0',
      source: {
        type: 'checkout_session_line_item',
        invoice: null,
        invoice_line_item: null,
        checkout_session: cs.id,
        checkout_session_line_item: line.id,
      },
    });
    expect(await balance(buyer.id, type.id)).toEqual(['2000', '2000']);

    // The payment's transition recorded again, and the hook run again by hand:
    // the line already granted, so nothing is granted twice.
    await applyProviderPaymentResult(intent, {
      status: 'succeeded',
      chargeObjectId: `ch_${intent.providerObjectId}`,
    });
    await gatewayDb().transaction((tx) => followIntentForCheckout(tx, intent));
    const { grantCreditsForPaidSession } = await import('../../services/billingEngine/paidCredits');
    const { findSessionByIntentId } = await import('../../db/payments/checkoutSessionRepository');
    await gatewayDb().transaction(async (tx) =>
      grantCreditsForPaidSession(tx, must(await findSessionByIntentId(tx, intent.id))),
    );
    expect(await grantsOf(buyer.id)).toHaveLength(1);
    expect(await balance(buyer.id, type.id)).toEqual(['2000', '2000']);
    expect((await grantEvents()).map((event) => event.type)).toEqual([
      'billing.credit_grant.created',
    ]);
    // The database holds the line to one grant whatever the code does.
    const rows = await gatewayDb()
      .select({ id: creditGrants.id })
      .from(creditGrants)
      .where(eq(creditGrants.merchantId, merchant.id));
    expect(rows).toHaveLength(1);
  });

  test('a session that sells credits creates its customer, and grants to it', async () => {
    const type = await creditType();
    const pack = await creditPrice('500', '1000');
    const cs = await ok('POST', '/v1/checkout_sessions', {
      customer_email: 'guest@example.test',
      success_url: 'https://shop.example/done',
      line_items: [{ price: pack.id, quantity: 1 }],
    });
    expect(cs.customer_creation).toBe('if_required');
    await payCheckout(cs);
    const done = await ok('GET', `/v1/checkout_sessions/${cs.id}`);
    expect(done.customer).toMatch(/^cus_/);
    expect(await balance(done.customer, type.id)).toEqual(['1000', '1000']);
  });

  test('a refund voids only the unconsumed credits, pro rata; a full refund voids the grant', async () => {
    const type = await creditType();
    const pack = await creditPrice('500', '1000');
    const buyer = await customer(null, false);
    const cs = await ok('POST', '/v1/checkout_sessions', {
      customer: buyer.id,
      success_url: 'https://shop.example/done',
      line_items: [{ price: pack.id, quantity: 2 }],
    });
    const intent = await payCheckout(cs);
    expect(intent.amountReceived).toBe('1000');
    const [grant] = await grantsOf(buyer.id);

    // A quarter back: floor(2000 × 250 / 1000) = 500 voided, all of it unconsumed.
    await refund(intent.publicId, '250');
    expect(await balance(buyer.id, type.id)).toEqual(['1500', '1500']);
    expect((await ok('GET', `/v1/billing/credit_grants/${must(grant).id}`)).amount_voided).toBe(
      '500',
    );

    // The customer spends 1200 of the 1500 left; 100 more is in flight.
    await consume(buyer.id, type.id, '1200');
    await ok('POST', '/v1/billing/credit_reservations', {
      customer: buyer.id,
      credit_type: type.id,
      amount: '100',
      idempotency_key: 'in_flight',
    });
    expect(await balance(buyer.id, type.id)).toEqual(['200', '300']);

    // Half back in all (target 1000): 500 more is wanted, only the 200 unconsumed is taken.
    await refund(intent.publicId, '250');
    expect(await balance(buyer.id, type.id)).toEqual(['0', '100']);
    let now = await ok('GET', `/v1/billing/credit_grants/${must(grant).id}`);
    expect(now).toMatchObject({ amount_voided: '700', voided_at: null });

    // The rest back: the grant is void, and what the hold returns later is gone too.
    await refund(intent.publicId, '500');
    now = await ok('GET', `/v1/billing/credit_grants/${must(grant).id}`);
    expect(now.voided_at).not.toBeNull();
    expect(now.amount_voided).toBe('700');
    expect(await balance(buyer.id, type.id)).toEqual(['0', '0']);

    const events = await grantEvents();
    expect(events.map((event) => [event.type, event.previous])).toEqual([
      ['billing.credit_grant.created', null],
      ['billing.credit_grant.updated', { amount_voided: '0' }],
      ['billing.credit_grant.updated', { amount_voided: '500' }],
      ['billing.credit_grant.updated', { voided_at: null }],
    ]);
    expect(providerCalls).toEqual(['test:refund:250', 'test:refund:250', 'test:refund:500']);
  });

  test("a subscription grants per paid period, lapsing at the period's end", async () => {
    const type = await creditType();
    const tc = await clock();
    const payer = await customer(tc.id);
    const plan = await creditPrice('999', '100', { recurring: { interval: 'month' } });
    const sub = await ok('POST', '/v1/subscriptions', {
      customer: payer.id,
      items: [{ price: plan.id, quantity: 3 }],
    });
    expect(sub.status).toBe('active');
    let grants = await grantsOf(payer.id);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      amount: '300',
      effective_at: T0,
      expires_at: sub.current_period_end,
      source: { type: 'invoice_line_item', invoice: sub.latest_invoice },
    });
    expect(await balance(payer.id, type.id)).toEqual(['300', '300']);
    await consume(payer.id, type.id, '50');

    await advance(tc.id, sub.current_period_end + 2 * 3600);
    grants = await grantsOf(payer.id);
    expect(grants).toHaveLength(2);
    const renewed = await ok('GET', `/v1/subscriptions/${sub.id}`);
    expect(grants[1]).toMatchObject({
      amount: '300',
      expires_at: renewed.current_period_end,
      source: { type: 'invoice_line_item', invoice: renewed.latest_invoice },
    });
    // The first period's unspent 250 lapsed with it.
    expect(await balance(payer.id, type.id)).toEqual(['300', '300']);

    // Another month: one more grant, still one per period.
    await advance(tc.id, renewed.current_period_end + 2 * 3600);
    expect(await grantsOf(payer.id)).toHaveLength(3);
    expect(await balance(payer.id, type.id)).toEqual(['300', '300']);
  });

  test('expires_after on a recurring price counts from the period start; on a one-time price from the payment', async () => {
    await creditType();
    const tc = await clock();
    const payer = await customer(tc.id);
    const plan = await creditPrice(
      '999',
      '100',
      { recurring: { interval: 'month' } },
      { expires_after: { interval: 'month', interval_count: 3 } },
    );
    await ok('POST', '/v1/subscriptions', { customer: payer.id, items: [{ price: plan.id }] });
    const [grant] = await grantsOf(payer.id);
    expect(must(grant).expires_at).toBe(Date.UTC(2027, 3, 15, 12) / 1000);

    const pack = await creditPrice('500', '10', {}, { expires_after: { interval: 'day' } });
    const invoice = await ok('POST', '/v1/invoices', { customer: payer.id, currency: 'EUR' });
    await ok('POST', '/v1/invoiceitems', {
      customer: payer.id,
      invoice: invoice.id,
      price: pack.id,
      quantity: 4,
    });
    await ok('POST', `/v1/invoices/${invoice.id}/finalize`, {});
    await ok('POST', `/v1/invoices/${invoice.id}/pay`, {});
    const packGrant = must((await grantsOf(payer.id)).at(-1));
    expect(packGrant).toMatchObject({ amount: '40', effective_at: T0, expires_at: T0 + DAY });
  });

  test('a credit note voids its line share once; a note that refunds is not counted again as a refund', async () => {
    const type = await creditType();
    const payer = await customer(null);
    const pack = await creditPrice('1000', '500');
    const other = await ok('POST', '/v1/prices', {
      product: (await ok('POST', '/v1/products', { name: 'Shipping' })).id,
      currency: 'EUR',
      unit_amount: '1000',
    });
    const invoice = await ok('POST', '/v1/invoices', { customer: payer.id, currency: 'EUR' });
    for (const price of [pack.id, other.id]) {
      await ok('POST', '/v1/invoiceitems', {
        customer: payer.id,
        invoice: invoice.id,
        price,
        quantity: 2,
      });
    }
    await ok('POST', `/v1/invoices/${invoice.id}/finalize`, {});
    await ok('POST', `/v1/invoices/${invoice.id}/pay`, {});
    const [grant] = await grantsOf(payer.id);
    expect(grant).toMatchObject({ amount: '1000', source: { type: 'invoice_line_item' } });
    expect(await balance(payer.id, type.id)).toEqual(['1000', '1000']);

    const lines = (await ok('GET', `/v1/invoices/${invoice.id}/lines`)).data as Json[];
    const packLine = must(
      lines.find((line) => line.price?.id === pack.id || line.price === pack.id),
    );
    // A quarter of the pack line refunded through a note: 250 voided, not also
    // counted as a refund of the payment (which would touch the line twice).
    const note = await ok('POST', '/v1/credit_notes', {
      invoice: invoice.id,
      lines: [{ type: 'invoice_line_item', invoice_line_item: packLine.id, amount: '500' }],
    });
    expect(note.refund).toMatch(/^re_/);
    expect(await balance(payer.id, type.id)).toEqual(['750', '750']);

    // The other line's note takes nothing from the pack's credits.
    const otherLine = must(lines.find((line) => line.id !== packLine.id));
    await ok('POST', '/v1/credit_notes', {
      invoice: invoice.id,
      lines: [{ type: 'invoice_line_item', invoice_line_item: otherLine.id, amount: '2000' }],
    });
    expect(await balance(payer.id, type.id)).toEqual(['750', '750']);

    // The rest of the pack line: the grant is void.
    await ok('POST', '/v1/credit_notes', {
      invoice: invoice.id,
      lines: [{ type: 'invoice_line_item', invoice_line_item: packLine.id, amount: '1500' }],
    });
    const after = await ok('GET', `/v1/billing/credit_grants/${must(grant).id}`);
    expect(after).toMatchObject({ amount_voided: '1000' });
    expect(after.voided_at).not.toBeNull();
    expect(await balance(payer.id, type.id)).toEqual(['0', '0']);
    expect((await grantEvents()).map((event) => [event.type, event.previous])).toEqual([
      ['billing.credit_grant.created', null],
      ['billing.credit_grant.updated', { amount_voided: '0' }],
      ['billing.credit_grant.updated', { amount_voided: '250', voided_at: null }],
    ]);
  });
});
