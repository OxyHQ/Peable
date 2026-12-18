/**
 * Billing credits (ADR 0027 D6, slice 1) over HTTP, against a real Postgres,
 * through the real gateway with only the Oxy credential stubbed. Every answer
 * is checked against its contract by the test preload.
 *
 * Pinned: credit types (lookup keys never reused), credit grants (create,
 * update, expire, void, each recording its event in the write's transaction),
 * the balance summary's arithmetic on the customer's clock (effective, lapsed
 * and voided grants; priorities never change a sum), idempotent creates and
 * merchant scoping by public id.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import { createGateway, type Gateway } from '../../server';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import {
  POSTGRES_TESTS_ENABLED,
  resetGatewayTables,
  seedMerchant,
  storedEvents,
  useGatewayDatabase,
} from '../../__tests__/helpers/gatewayTestDatabase';
import { must } from '../../__tests__/helpers/must';

// biome-ignore lint/suspicious/noExplicitAny: wire JSON read by many assertions
type Json = Record<string, any>;

const APP = 'app_credits';
const OTHER_APP = 'app_credits_other';
let appId = APP;
let gateway: Gateway | undefined;
let baseUrl = '';
let merchant: MerchantRow;

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId,
    appName: 'credits',
    scopes: ['payments:read', 'payments:write'],
    credentialId: 'c',
    ownerAccountId: 'owner',
    environment: 'development',
    tier: 'external',
  };
  next();
};

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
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

async function clockAt(at: number): Promise<Json> {
  return ok('POST', '/v1/test_helpers/test_clocks', { frozen_time: at, name: 'credits' });
}

async function advance(clockId: string, to: number): Promise<void> {
  const advanced = await ok('POST', `/v1/test_helpers/test_clocks/${clockId}/advance`, {
    frozen_time: to,
  });
  expect(advanced.status).toBe('ready');
}

async function customerOn(clockId: string | null): Promise<Json> {
  return ok('POST', '/v1/customers', {
    email: 'payer@example.test',
    ...(clockId ? { test_clock: clockId } : {}),
  });
}

async function creditType(lookupKey = 'gemies_credit'): Promise<Json> {
  return ok('POST', '/v1/billing/credit_types', { lookup_key: lookupKey, name: 'Gemies credits' });
}

async function grant(customer: string, type: string, fields: Json = {}): Promise<Json> {
  return ok('POST', '/v1/billing/credit_grants', {
    customer,
    credit_type: type,
    amount: '100',
    category: 'promotional',
    ...fields,
  });
}

async function balanceOf(customer: string, type?: string): Promise<Json> {
  return ok(
    'GET',
    `/v1/billing/credit_balance_summary?customer=${customer}${type ? `&credit_type=${type}` : ''}`,
  );
}

const errorOf = (answer: { json: Json }) => answer.json.error as Json;

useGatewayDatabase();

beforeAll(() => {
  gateway = createGateway({
    requireMerchant: stubRequireMerchant,
    optionalServiceAuth: (_req, _res, next) => next(),
    publicRateLimit: (_req, _res, next) => next(),
  });
  gateway.httpServer.listen(0);
  baseUrl = `http://127.0.0.1:${(gateway.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  gateway?.io.close();
  gateway?.httpServer.close();
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('billing credits', () => {
  beforeEach(async () => {
    appId = APP;
    await resetGatewayTables();
    merchant = await seedMerchant({ oxyAppId: APP, environment: 'development' });
  });

  test('a credit type is created, listed, read and renamed; its lookup_key is never reused', async () => {
    const type = await creditType();
    expect(type).toMatchObject({
      object: 'billing.credit_type',
      livemode: false,
      lookup_key: 'gemies_credit',
      name: 'Gemies credits',
      metadata: {},
    });
    expect(type.id).toStartWith('crtyp_');

    const again = await call('POST', '/v1/billing/credit_types', {
      lookup_key: 'gemies_credit',
      name: 'Other',
    });
    expect([again.status, errorOf(again).code, errorOf(again).param]).toEqual([
      400,
      'credit_type_lookup_key_taken',
      'lookup_key',
    ]);

    await creditType('oxy_one_credit');
    const listed = await ok('GET', '/v1/billing/credit_types');
    expect(listed.data.map((row: Json) => row.lookup_key)).toEqual([
      'oxy_one_credit',
      'gemies_credit',
    ]);
    const byKey = await ok('GET', '/v1/billing/credit_types?lookup_key=gemies_credit');
    expect(byKey.data.map((row: Json) => row.id)).toEqual([type.id]);

    const renamed = await ok('POST', `/v1/billing/credit_types/${type.id}`, {
      name: 'Gemies',
      metadata: { app: 'gemies' },
    });
    expect(renamed).toMatchObject({ name: 'Gemies', metadata: { app: 'gemies' } });
    expect(await ok('GET', `/v1/billing/credit_types/${type.id}`)).toEqual(renamed);
    const lookupKeyFixed = await call('POST', `/v1/billing/credit_types/${type.id}`, {
      lookup_key: 'other',
    });
    expect(lookupKeyFixed.status).toBe(400);
  });

  test('a credit grant is created with its defaults and records billing.credit_grant.created', async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    const created = await grant(payer.id, type.id, { amount: '1000', name: 'Welcome' });
    expect(created).toMatchObject({
      object: 'billing.credit_grant',
      livemode: false,
      customer: payer.id,
      credit_type: type.id,
      amount: '1000',
      category: 'promotional',
      expires_at: null,
      priority: 50,
      name: 'Welcome',
      source: { type: 'api' },
      metadata: {},
      voided_at: null,
    });
    expect(created.id).toStartWith('credgr_');
    expect(created.effective_at).toBe(created.created);

    const events = await storedEvents({
      merchantId: merchant.id,
      type: 'billing.credit_grant.created',
    });
    expect(events).toHaveLength(1);
    expect(must(events[0]).event.data.object as Json).toEqual(created);

    const expanded = await ok('GET', `/v1/billing/credit_grants/${created.id}?expand[]=customer`);
    expect(expanded.customer).toMatchObject({ object: 'customer', id: payer.id });
  });

  test('a create refuses bad amounts, unknown references and an expiry not after the start', async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    for (const amount of ['0', '-5', '1.5', '007', 10]) {
      const answer = await call('POST', '/v1/billing/credit_grants', {
        customer: payer.id,
        credit_type: type.id,
        amount,
        category: 'paid',
      });
      expect([answer.status, errorOf(answer).param]).toEqual([400, 'amount']);
    }
    const noCustomer = await call('POST', '/v1/billing/credit_grants', {
      customer: 'cus_nope',
      credit_type: type.id,
      amount: '1',
      category: 'paid',
    });
    expect([noCustomer.status, errorOf(noCustomer).param]).toEqual([400, 'customer']);
    const noType = await call('POST', '/v1/billing/credit_grants', {
      customer: payer.id,
      credit_type: 'crtyp_nope',
      amount: '1',
      category: 'paid',
    });
    expect([noType.status, errorOf(noType).param]).toEqual([400, 'credit_type']);
    const now = Math.floor(Date.now() / 1000);
    const backwards = await call('POST', '/v1/billing/credit_grants', {
      customer: payer.id,
      credit_type: type.id,
      amount: '1',
      category: 'paid',
      effective_at: now + DAY,
      expires_at: now + 3600,
    });
    expect([backwards.status, errorOf(backwards).param]).toEqual([400, 'expires_at']);
    const priority = await call('POST', '/v1/billing/credit_grants', {
      customer: payer.id,
      credit_type: type.id,
      amount: '1',
      category: 'paid',
      priority: 101,
    });
    expect([priority.status, errorOf(priority).param]).toEqual([400, 'priority']);
  });

  test('the balance counts live grants only, on the customer clock; priorities never change a sum', async () => {
    const clock = await clockAt(T0);
    const payer = await customerOn(clock.id);
    const credits = await creditType('gemies_credit');
    const files = await creditType('homiio_file');

    // Live now, in two priorities.
    await grant(payer.id, credits.id, { amount: '1000', priority: 0, category: 'paid' });
    await grant(payer.id, credits.id, { amount: '250', priority: 100 });
    // Starts tomorrow.
    await grant(payer.id, credits.id, { amount: '40', effective_at: T0 + DAY });
    // Lapses in two days.
    await grant(payer.id, credits.id, { amount: '7', expires_at: T0 + 2 * DAY });
    // Voided.
    const voided = await grant(payer.id, credits.id, { amount: '5000' });
    await ok('POST', `/v1/billing/credit_grants/${voided.id}/void`, {});
    // Another type: its own balance.
    await grant(payer.id, files.id, { amount: '3' });
    // Beyond a JS number, still exact.
    const big = await grant(payer.id, files.id, { amount: '9007199254740993' });

    const now = await balanceOf(payer.id, credits.id);
    expect(now).toEqual({
      object: 'billing.credit_balance_summary',
      livemode: false,
      customer: payer.id,
      balances: [{ credit_type: credits.id, available_balance: '1257', ledger_balance: '1257' }],
    });
    expect((await balanceOf(payer.id)).balances).toEqual([
      { credit_type: credits.id, available_balance: '1257', ledger_balance: '1257' },
      {
        credit_type: files.id,
        available_balance: '9007199254740996',
        ledger_balance: '9007199254740996',
      },
    ]);
    await ok('POST', `/v1/billing/credit_grants/${big.id}/void`, {});

    await advance(clock.id, T0 + DAY);
    expect((await balanceOf(payer.id, credits.id)).balances[0].available_balance).toBe('1297');
    // `expires_at` is exclusive: at the instant it lapses, it no longer counts.
    await advance(clock.id, T0 + 2 * DAY);
    expect((await balanceOf(payer.id, credits.id)).balances[0].available_balance).toBe('1290');
    expect((await balanceOf(payer.id, files.id)).balances[0].available_balance).toBe('3');
  });

  test('a customer with no grant of a type has a zero balance of it, and none listed without it', async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    expect((await balanceOf(payer.id, type.id)).balances).toEqual([
      { credit_type: type.id, available_balance: '0', ledger_balance: '0' },
    ]);
    expect((await balanceOf(payer.id)).balances).toEqual([]);
    const missingCustomer = await call(
      'GET',
      '/v1/billing/credit_balance_summary?customer=cus_nope',
    );
    expect([missingCustomer.status, errorOf(missingCustomer).param]).toEqual([400, 'customer']);
    const noCustomer = await call('GET', '/v1/billing/credit_balance_summary');
    expect(noCustomer.status).toBe(400);
  });

  test('expire, void and update move only what they say, each recording billing.credit_grant.updated', async () => {
    const clock = await clockAt(T0);
    const payer = await customerOn(clock.id);
    const type = await creditType();
    const created = await grant(payer.id, type.id, { amount: '500' });

    const later = await ok('POST', `/v1/billing/credit_grants/${created.id}`, {
      expires_at: T0 + 10 * DAY,
      metadata: { order: 'o_1' },
    });
    expect(later).toMatchObject({ expires_at: T0 + 10 * DAY, metadata: { order: 'o_1' } });
    const cleared = await ok('POST', `/v1/billing/credit_grants/${created.id}`, {
      expires_at: '',
    });
    expect(cleared.expires_at).toBeNull();
    const past = await call('POST', `/v1/billing/credit_grants/${created.id}`, {
      expires_at: T0 - DAY,
    });
    expect([past.status, errorOf(past).param]).toEqual([400, 'expires_at']);
    const immutable = await call('POST', `/v1/billing/credit_grants/${created.id}`, {
      amount: '1',
    });
    expect(immutable.status).toBe(400);
    // Nothing moved: no event.
    await ok('POST', `/v1/billing/credit_grants/${created.id}`, {});

    const expired = await ok('POST', `/v1/billing/credit_grants/${created.id}/expire`, {});
    expect(expired.expires_at).toBe(T0);
    expect((await balanceOf(payer.id, type.id)).balances[0].available_balance).toBe('0');
    const again = await call('POST', `/v1/billing/credit_grants/${created.id}/expire`, {});
    expect([again.status, errorOf(again).code]).toEqual([400, 'credit_grant_unexpected_state']);
    const revive = await call('POST', `/v1/billing/credit_grants/${created.id}`, {
      expires_at: T0 + DAY,
    });
    expect([revive.status, errorOf(revive).code]).toEqual([400, 'credit_grant_unexpected_state']);
    // Metadata still changes on a lapsed grant.
    await ok('POST', `/v1/billing/credit_grants/${created.id}`, { metadata: { note: 'x' } });

    const voided = await ok('POST', `/v1/billing/credit_grants/${created.id}/void`, {});
    expect(voided.voided_at).toBe(T0);
    const twice = await call('POST', `/v1/billing/credit_grants/${created.id}/void`, {});
    expect([twice.status, errorOf(twice).code]).toEqual([400, 'credit_grant_unexpected_state']);

    const updates = await storedEvents({
      merchantId: merchant.id,
      type: 'billing.credit_grant.updated',
    });
    expect(
      updates.map(({ event }) => Object.keys(event.data.previous_attributes ?? {}).sort()),
    ).toEqual([
      ['expires_at', 'metadata'],
      ['expires_at'],
      ['expires_at'],
      ['metadata'],
      ['voided_at'],
    ]);
    expect(must(updates.at(-1)).event.data.object as Json).toEqual(voided);
  });

  test('a grant list filters by customer and credit type, newest first', async () => {
    const first = await customerOn(null);
    const second = await customerOn(null);
    const credits = await creditType('gemies_credit');
    const files = await creditType('homiio_file');
    const a = await grant(first.id, credits.id);
    const b = await grant(second.id, credits.id);
    const c = await grant(first.id, files.id);
    const ids = async (query: string) =>
      (await ok('GET', `/v1/billing/credit_grants${query}`)).data.map((row: Json) => row.id);
    expect(await ids('')).toEqual([c.id, b.id, a.id]);
    expect(await ids(`?customer=${first.id}`)).toEqual([c.id, a.id]);
    expect(await ids(`?credit_type=${credits.id}`)).toEqual([b.id, a.id]);
    expect(await ids(`?customer=${first.id}&credit_type=${files.id}`)).toEqual([c.id]);
    expect(await ids(`?limit=1&starting_after=${c.id}`)).toEqual([b.id]);
    const unknown = await call('GET', '/v1/billing/credit_grants?customer=cus_nope');
    expect([unknown.status, errorOf(unknown).param]).toEqual([400, 'customer']);
  });

  test('a create with an Idempotency-Key is replayed, not repeated', async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    const body = { customer: payer.id, credit_type: type.id, amount: '10', category: 'paid' };
    const headers = { 'Idempotency-Key': 'credit-pack-order-1' };
    const first = await call('POST', '/v1/billing/credit_grants', body, headers);
    const second = await call('POST', '/v1/billing/credit_grants', body, headers);
    expect(first.status).toBe(200);
    expect(second.json).toEqual(first.json);
    expect((await ok('GET', '/v1/billing/credit_grants')).data).toHaveLength(1);
    expect(
      await storedEvents({ merchantId: merchant.id, type: 'billing.credit_grant.created' }),
    ).toHaveLength(1);
    const changed = await call(
      'POST',
      '/v1/billing/credit_grants',
      { ...body, amount: '11' },
      headers,
    );
    expect(changed.status).toBe(400);
    expect((await balanceOf(payer.id, type.id)).balances[0].available_balance).toBe('10');
  });

  test("another merchant can neither read nor use a merchant's credit types and grants", async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    const created = await grant(payer.id, type.id);

    await seedMerchant({ oxyAppId: OTHER_APP, environment: 'development' });
    appId = OTHER_APP;
    const theirs = await customerOn(null);
    expect((await call('GET', `/v1/billing/credit_types/${type.id}`)).status).toBe(404);
    expect((await call('GET', `/v1/billing/credit_grants/${created.id}`)).status).toBe(404);
    expect((await call('POST', `/v1/billing/credit_grants/${created.id}/void`, {})).status).toBe(
      404,
    );
    expect((await ok('GET', '/v1/billing/credit_grants')).data).toEqual([]);
    expect((await ok('GET', '/v1/billing/credit_types')).data).toEqual([]);
    const useTheirType = await call('POST', '/v1/billing/credit_grants', {
      customer: theirs.id,
      credit_type: type.id,
      amount: '1',
      category: 'paid',
    });
    expect([useTheirType.status, errorOf(useTheirType).param]).toEqual([400, 'credit_type']);
    const readTheirCustomer = await call(
      'GET',
      `/v1/billing/credit_balance_summary?customer=${payer.id}`,
    );
    expect([readTheirCustomer.status, errorOf(readTheirCustomer).param]).toEqual([400, 'customer']);
    // Its own lookup keys are its own.
    await creditType('gemies_credit');
    appId = APP;
    expect((await ok('GET', `/v1/billing/credit_grants/${created.id}`)).voided_at).toBeNull();
  });

  test('a webhook endpoint can subscribe to the credit grant events', async () => {
    const endpoint = await ok('POST', '/v1/webhook_endpoints', {
      url: 'https://example.test/hooks',
      enabled_events: ['billing.credit_grant.created', 'billing.credit_grant.updated'],
    });
    expect(endpoint.enabled_events).toEqual([
      'billing.credit_grant.created',
      'billing.credit_grant.updated',
    ]);
  });
});
