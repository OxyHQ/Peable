/**
 * Entitlement values and time-boxed grants (ADR 0027 D5) over HTTP, against a
 * real Postgres, with a recording fake card provider behind the registry and
 * TEST CLOCKS driving time. Every answer is checked against its contract by
 * the test preload.
 *
 * Pinned: a boolean feature is unchanged (`value: null`); a quantity feature
 * combines `max` (quantity ignored) and `sum` (times the item's quantity)
 * across subscriptions, and a value moving alone records a summary event; a
 * 30-day pass bought once (a paid invoice line of a one-time price) grants and
 * then runs out on a test clock with ONE summary event; a payment-mode
 * Checkout Session grants once however often its completion is re-applied,
 * and a full refund (never a partial one) ends it; the read by `oxy_account`
 * and `lookup_key`; and the refusals.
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

const payments = new Map<string, ProviderPaymentResult & { amount: string }>();
let counter = 0;

function fakeCardProvider(mode: ProviderMode) {
  return {
    id: 'stripe' as const,
    createPayment: async (request: {
      intentId: string;
      amount: { amount: string };
      paymentMethodObjectId?: string;
    }) => {
      const id = `pi_fake_ent_${mode}_${++counter}`;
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
    refund: async () => ({ providerObjectId: `re_fake_${++counter}`, state: 'succeeded' as const }),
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
const { findSessionForMerchant } = await import('../../db/payments/checkoutSessionRepository');
const { grantEntitlementsForCheckoutSession } = await import(
  '../../services/billingEngine/entitlements'
);
const { customers, entitlementGrants } = await import('../../db/schema');
const { eq } = await import('drizzle-orm');
type MerchantRow = import('../../db/merchants/merchantRepository').MerchantRow;

// biome-ignore lint/suspicious/noExplicitAny: wire JSON read by many assertions
type Json = Record<string, any>;
let appId = 'app_entitlement_values';
let baseUrl = '';
let gateway: ReturnType<typeof createGateway> | undefined;
let merchant: MerchantRow;
let restoreModes: () => void = () => undefined;

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId,
    appName: 'entitlements',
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
  appId = `app_ent_values_${++counter}`;
  merchant = await seedMerchant({ oxyAppId: appId, environment: 'development', firstParty: true });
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

async function refused(
  method: string,
  path: string,
  body: unknown,
): Promise<{ code: string; param: string | undefined; message: string }> {
  const answer = await call(method, path, body);
  expect(answer.status).toBe(400);
  return answer.json.error as { code: string; param: string | undefined; message: string };
}

const DAY = 86_400;
const T0 = Date.UTC(2027, 0, 15, 12) / 1000;

async function clock(at = T0): Promise<Json> {
  return ok('POST', '/v1/test_helpers/test_clocks', { frozen_time: at, name: 'entitlements' });
}

async function advance(clockId: string, to: number): Promise<void> {
  const advanced = await ok('POST', `/v1/test_helpers/test_clocks/${clockId}/advance`, {
    frozen_time: to,
  });
  expect(advanced.status).toBe('ready');
}

/** A customer (on `clockId`) with a saved card as its default. */
async function customer(clockId: string | null): Promise<Json> {
  const created = await ok('POST', '/v1/customers', {
    email: 'payer@example.test',
    ...(clockId ? { test_clock: clockId } : {}),
  });
  const row = must(await findCustomerForMerchant(gatewayDb(), created.id, merchant.id));
  const { row: method } = await registerPaymentMethod(gatewayDb(), {
    publicId: `pm_ent_${++counter}`,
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
    providerObjectId: `pm_provider_ent_${++counter}`,
  });
  return ok('POST', `/v1/customers/${created.id}`, {
    invoice_settings: { default_payment_method: method.publicId },
  });
}

async function product(name: string): Promise<string> {
  return (await ok('POST', '/v1/products', { name })).id;
}

async function monthly(productId: string, unitAmount = '500'): Promise<string> {
  return (
    await ok('POST', '/v1/prices', {
      product: productId,
      currency: 'EUR',
      unit_amount: unitAmount,
      recurring: { interval: 'month' },
    })
  ).id;
}

async function oneTime(productId: string, unitAmount = '300'): Promise<string> {
  return (
    await ok('POST', '/v1/prices', { product: productId, currency: 'EUR', unit_amount: unitAmount })
  ).id;
}

async function feature(lookupKey: string, fields: Json = {}): Promise<Json> {
  return ok('POST', '/v1/entitlements/features', {
    lookup_key: lookupKey,
    name: lookupKey,
    ...fields,
  });
}

async function active(customerId: string): Promise<{ key: string; value: string | null }[]> {
  const list = await ok('GET', `/v1/entitlements/active_entitlements?customer=${customerId}`);
  expect(list.has_more).toBe(false);
  return (list.data as Json[]).map((e) => ({ key: e.lookup_key, value: e.value }));
}

/** Every summary event's entitlements, oldest first, as `key=value` strings. */
async function summaries(): Promise<string[][]> {
  return (
    await storedEvents({
      merchantId: merchant.id,
      type: 'entitlements.active_entitlement_summary.updated',
    })
  ).map(({ event }) =>
    ((event.data.object as Json).entitlements.data as Json[]).map(
      (e) => `${e.lookup_key}=${e.value}`,
    ),
  );
}

/** A paid invoice of one one-time price, `quantity` of it. */
async function buyOnInvoice(customerId: string, priceId: string, quantity = 1): Promise<Json> {
  const invoice = await ok('POST', '/v1/invoices', { customer: customerId, currency: 'EUR' });
  await ok('POST', '/v1/invoiceitems', {
    customer: customerId,
    invoice: invoice.id,
    price: priceId,
    quantity,
  });
  await ok('POST', `/v1/invoices/${invoice.id}/finalize`, {});
  const paid = await ok('POST', `/v1/invoices/${invoice.id}/pay`, {});
  expect(paid.status).toBe('paid');
  return paid;
}

describe.skipIf(!POSTGRES_TESTS_ENABLED)('entitlement values (ADR 0027 D5)', () => {
  test('a boolean feature is unchanged: no combination, no value', async () => {
    const plus = await feature('mention_plus');
    expect(plus).toMatchObject({ value_type: 'boolean', combination: null });
    const prod = await product('Plus');
    const attached = await ok('POST', `/v1/products/${prod}/features`, {
      entitlement_feature: plus.id,
    });
    expect(attached).toMatchObject({ value: null, duration: null });
    const payer = await customer(null);
    await ok('POST', '/v1/subscriptions', {
      customer: payer.id,
      items: [{ price: await monthly(prod) }],
    });
    expect(await active(payer.id)).toEqual([{ key: 'mention_plus', value: null }]);
    expect(await summaries()).toEqual([['mention_plus=null']]);
  });

  test('max takes the largest value whatever the quantity; sum adds each value times its quantity', async () => {
    const storage = await feature('storage_gb', { value_type: 'quantity', combination: 'max' });
    const seats = await feature('seats', { value_type: 'quantity', combination: 'sum' });
    expect(storage).toMatchObject({ value_type: 'quantity', combination: 'max' });
    const small = await product('Small');
    const large = await product('Large');
    await ok('POST', `/v1/products/${small}/features`, {
      entitlement_feature: storage.id,
      value: '100',
    });
    await ok('POST', `/v1/products/${small}/features`, {
      entitlement_feature: seats.id,
      value: '5',
    });
    await ok('POST', `/v1/products/${large}/features`, {
      entitlement_feature: storage.id,
      value: '500',
    });
    await ok('POST', `/v1/products/${large}/features`, {
      entitlement_feature: seats.id,
      value: '3',
    });
    const payer = await customer(null);
    const first = await ok('POST', '/v1/subscriptions', {
      customer: payer.id,
      items: [{ price: await monthly(small), quantity: 2 }],
    });
    expect(await active(payer.id)).toEqual([
      { key: 'seats', value: '10' },
      { key: 'storage_gb', value: '100' },
    ]);
    await ok('POST', '/v1/subscriptions', {
      customer: payer.id,
      items: [{ price: await monthly(large) }],
    });
    // 5 × 2 + 3 seats; the largest storage, not 100 × 2 + 500.
    expect(await active(payer.id)).toEqual([
      { key: 'seats', value: '13' },
      { key: 'storage_gb', value: '500' },
    ]);
    // A quantity change moves only a value: still a summary event.
    const item = must((first.items.data as Json[])[0]);
    await ok('POST', `/v1/subscription_items/${item.id}`, {
      quantity: 4,
      proration_behavior: 'none',
    });
    expect(await active(payer.id)).toEqual([
      { key: 'seats', value: '23' },
      { key: 'storage_gb', value: '500' },
    ]);
    expect(await summaries()).toEqual([
      ['seats=10', 'storage_gb=100'],
      ['seats=13', 'storage_gb=500'],
      ['seats=23', 'storage_gb=500'],
    ]);
  });

  test('a 30-day pass bought once grants from the paid time, then runs out with one summary event', async () => {
    const tc = await clock();
    const pass = await feature('watch_pass');
    const seats = await feature('pass_seats', { value_type: 'quantity', combination: 'sum' });
    const passProduct = await product('Watch pass');
    await ok('POST', `/v1/products/${passProduct}/features`, {
      entitlement_feature: pass.id,
      duration: { interval: 'day', interval_count: 30 },
    });
    const attached = await ok('POST', `/v1/products/${passProduct}/features`, {
      entitlement_feature: seats.id,
      value: '2',
      duration: { interval: 'day', interval_count: 30 },
    });
    expect(attached).toMatchObject({
      value: '2',
      duration: { interval: 'day', interval_count: 30 },
    });
    const payer = await customer(tc.id);
    expect(await active(payer.id)).toEqual([]);
    await buyOnInvoice(payer.id, await oneTime(passProduct), 3);
    // Two seats per pass, three bought: six seats, for 30 days (not 90).
    expect(await active(payer.id)).toEqual([
      { key: 'pass_seats', value: '6' },
      { key: 'watch_pass', value: null },
    ]);
    await advance(tc.id, T0 + 29 * DAY);
    expect(await active(payer.id)).toHaveLength(2);
    await advance(tc.id, T0 + 31 * DAY);
    expect(await active(payer.id)).toEqual([]);
    expect(await summaries()).toEqual([['pass_seats=6', 'watch_pass=null'], []]);
    // Another pass on top of nothing grants again, a new 30 days.
    await buyOnInvoice(payer.id, await oneTime(passProduct));
    expect((await active(payer.id)).map((e) => e.key)).toEqual(['pass_seats', 'watch_pass']);
  });

  test('a subscription to a product whose attachment has a duration grants while it is active', async () => {
    const pass = await feature('both_ways');
    const prod = await product('Both');
    await ok('POST', `/v1/products/${prod}/features`, {
      entitlement_feature: pass.id,
      duration: { interval: 'month' },
    });
    const payer = await customer(null);
    const sub = await ok('POST', '/v1/subscriptions', {
      customer: payer.id,
      items: [{ price: await monthly(prod) }],
    });
    expect(await active(payer.id)).toEqual([{ key: 'both_ways', value: null }]);
    // A recurring invoice line is not a one-time purchase: no grant outlives it.
    await ok('DELETE', `/v1/subscriptions/${sub.id}`, {});
    expect(await active(payer.id)).toEqual([]);
  });
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('a one-time Checkout Session grants (ADR 0027 D5)', () => {
  async function session(body: Json): Promise<Json> {
    const created = await call('POST', '/v1/checkout_sessions', body);
    if (created.status !== 201 && created.status !== 200) {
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

  async function paidSession(
    customerId: string,
    priceId: string,
  ): Promise<{ cs: Json; intent: string }> {
    const cs = await session({
      mode: 'payment',
      customer: customerId,
      success_url: 'https://shop.example/done',
      line_items: [{ price: priceId, quantity: 1 }],
    });
    const confirmed = await payer(cs, '/confirm', {});
    expect(confirmed.status).toBe(200);
    const intentId = confirmed.json.payment_intent.id ?? confirmed.json.payment_intent;
    const intent = must(await findIntentForMerchant(gatewayDb(), intentId, merchant.id));
    await applyProviderPaymentResult(intent, {
      status: 'succeeded',
      chargeObjectId: `ch_${intent.providerObjectId}`,
    });
    expect((await payer(cs, '')).json).toMatchObject({
      status: 'complete',
      payment_status: 'paid',
    });
    return { cs, intent: intentId };
  }

  test('completion grants once however often it is applied; a full refund ends it, a partial one does not', async () => {
    const pass = await feature('day_pass');
    const prod = await product('Day pass');
    await ok('POST', `/v1/products/${prod}/features`, {
      entitlement_feature: pass.id,
      duration: { interval: 'day' },
    });
    const buyer = await customer(null);
    const { cs, intent } = await paidSession(buyer.id, await oneTime(prod, '1000'));
    expect(await active(buyer.id)).toEqual([{ key: 'day_pass', value: null }]);

    // The completion re-applied (a re-delivered provider result, a second
    // call): still one grant and one summary event.
    const row = must(await findIntentForMerchant(gatewayDb(), intent, merchant.id));
    await applyProviderPaymentResult(row, {
      status: 'succeeded',
      chargeObjectId: `ch_${row.providerObjectId}`,
    });
    const stored = must(await findSessionForMerchant(gatewayDb(), cs.id, merchant.id));
    await gatewayDb().transaction((tx) => grantEntitlementsForCheckoutSession(tx, stored));
    const buyerRow = must(await findCustomerForMerchant(gatewayDb(), buyer.id, merchant.id));
    const grants = await gatewayDb()
      .select()
      .from(entitlementGrants)
      .where(eq(entitlementGrants.customerId, buyerRow.id));
    expect(grants).toHaveLength(1);
    expect(must(grants[0]).endsAt.getTime() - must(grants[0]).startsAt.getTime()).toBe(DAY * 1000);
    expect(await summaries()).toEqual([['day_pass=null']]);

    await ok('POST', '/v1/refunds', { payment_intent: intent, external_ref: 'r1', amount: '400' });
    expect(await active(buyer.id)).toEqual([{ key: 'day_pass', value: null }]);
    await ok('POST', '/v1/refunds', { payment_intent: intent, external_ref: 'r2', amount: '600' });
    expect(await active(buyer.id)).toEqual([]);
    expect(await summaries()).toEqual([['day_pass=null'], []]);
  });

  test('a session without a customer grants nothing', async () => {
    const pass = await feature('guest_pass');
    const prod = await product('Guest pass');
    await ok('POST', `/v1/products/${prod}/features`, {
      entitlement_feature: pass.id,
      duration: { interval: 'week' },
    });
    const cs = await session({
      mode: 'payment',
      success_url: 'https://shop.example/done',
      line_items: [{ price: await oneTime(prod), quantity: 1 }],
    });
    await payer(cs, '', { customer_details: { email: 'guest@example.test' } });
    const confirmed = await payer(cs, '/confirm', {});
    expect(confirmed.status).toBe(200);
    const intentId = confirmed.json.payment_intent.id ?? confirmed.json.payment_intent;
    const intent = must(await findIntentForMerchant(gatewayDb(), intentId, merchant.id));
    await applyProviderPaymentResult(intent, {
      status: 'succeeded',
      chargeObjectId: `ch_${intent.providerObjectId}`,
    });
    expect((await payer(cs, '')).json).toMatchObject({
      status: 'complete',
      payment_status: 'paid',
    });
    expect(
      must(await findSessionForMerchant(gatewayDb(), cs.id, merchant.id)).customerId,
    ).toBeNull();
    expect(await gatewayDb().select().from(entitlementGrants)).not.toContainEqual(
      expect.objectContaining({ merchantId: merchant.id }),
    );
  });
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('the read (ADR 0027 D5.4)', () => {
  test('by oxy_account and lookup_key; an account with no customer holds nothing', async () => {
    const plus = await feature('allo_plus');
    const storage = await feature('allo_storage', { value_type: 'quantity', combination: 'max' });
    const prod = await product('Allo Plus');
    await ok('POST', `/v1/products/${prod}/features`, { entitlement_feature: plus.id });
    await ok('POST', `/v1/products/${prod}/features`, {
      entitlement_feature: storage.id,
      value: '50',
    });
    const payer = await customer(null);
    await gatewayDb()
      .update(customers)
      .set({ oxyAccountId: 'oxy_acct_ent' })
      .where(eq(customers.publicId, payer.id));
    await ok('POST', '/v1/subscriptions', {
      customer: payer.id,
      items: [{ price: await monthly(prod) }],
    });
    const byAccount = await ok(
      'GET',
      '/v1/entitlements/active_entitlements?oxy_account=oxy_acct_ent',
    );
    expect((byAccount.data as Json[]).map((e) => [e.lookup_key, e.value])).toEqual([
      ['allo_plus', null],
      ['allo_storage', '50'],
    ]);
    const one = await ok(
      'GET',
      '/v1/entitlements/active_entitlements?oxy_account=oxy_acct_ent&lookup_key=allo_storage',
    );
    expect((one.data as Json[]).map((e) => e.lookup_key)).toEqual(['allo_storage']);
    const notHeld = await ok(
      'GET',
      `/v1/entitlements/active_entitlements?customer=${payer.id}&lookup_key=nothing_like_it`,
    );
    expect(notHeld.data).toEqual([]);
    const nobody = await ok('GET', '/v1/entitlements/active_entitlements?oxy_account=oxy_nobody');
    expect(nobody).toMatchObject({ object: 'list', data: [], has_more: false });

    const both = await refused(
      'GET',
      `/v1/entitlements/active_entitlements?customer=${payer.id}&oxy_account=oxy_acct_ent`,
      undefined,
    );
    expect(both.param).toBe('oxy_account');
    const neither = await refused('GET', '/v1/entitlements/active_entitlements', undefined);
    expect(neither).toMatchObject({ code: 'parameter_missing', param: 'customer' });
    const unknown = await refused(
      'GET',
      '/v1/entitlements/active_entitlements?customer=cus_nope',
      undefined,
    );
    expect(unknown).toMatchObject({ code: 'resource_missing', param: 'customer' });
  });
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('refusals (ADR 0027 D5)', () => {
  test('a feature’s value type and combination are checked at creation and never updated', async () => {
    expect(
      await refused('POST', '/v1/entitlements/features', {
        lookup_key: 'q',
        name: 'q',
        value_type: 'quantity',
      }),
    ).toMatchObject({ code: 'parameter_missing', param: 'combination' });
    expect(
      await refused('POST', '/v1/entitlements/features', {
        lookup_key: 'b',
        name: 'b',
        combination: 'sum',
      }),
    ).toMatchObject({ code: 'parameter_invalid', param: 'combination' });
    const made = await feature('fixed', { value_type: 'quantity', combination: 'max' });
    for (const body of [{ value_type: 'boolean' }, { combination: 'sum' }]) {
      const answer = await call('POST', `/v1/entitlements/features/${made.id}`, body);
      expect(answer.status).toBe(400);
    }
    expect(await ok('GET', `/v1/entitlements/features/${made.id}`)).toMatchObject({
      value_type: 'quantity',
      combination: 'max',
    });
  });

  test('an attachment’s value follows its feature, as a whole number; a duration is at most three years', async () => {
    const flag = await feature('flag');
    const quota = await feature('quota', { value_type: 'quantity', combination: 'sum' });
    const prod = await product('Refusals');
    const attach = (body: Json) => refused('POST', `/v1/products/${prod}/features`, body);
    expect(await attach({ entitlement_feature: quota.id })).toMatchObject({
      code: 'parameter_missing',
      param: 'value',
    });
    expect(await attach({ entitlement_feature: flag.id, value: '1' })).toMatchObject({
      code: 'parameter_invalid',
      param: 'value',
    });
    for (const value of ['1.5', '-1', '01', '1e3', '1234567890123456789']) {
      expect((await attach({ entitlement_feature: quota.id, value })).param).toBe('value');
    }
    expect(
      await attach({
        entitlement_feature: flag.id,
        duration: { interval: 'month', interval_count: 37 },
      }),
    ).toMatchObject({ code: 'parameter_invalid', param: 'duration[interval_count]' });
    expect(await ok('GET', `/v1/products/${prod}/features`)).toMatchObject({ data: [] });
    const fine = await ok('POST', `/v1/products/${prod}/features`, {
      entitlement_feature: quota.id,
      value: '0',
      duration: { interval: 'year', interval_count: 3 },
    });
    expect(fine).toMatchObject({ value: '0', duration: { interval: 'year', interval_count: 3 } });
  });
});
