/**
 * Credit reservations and the credit ledger (ADR 0027 D6, slice 2) over HTTP,
 * against a real Postgres, through the real gateway with only the Oxy
 * credential stubbed. Every answer is checked against its contract by the
 * test preload.
 *
 * Pinned: reserve → settle | release | expire arithmetic across several grants
 * (one ledger row per grant), the spending order (priority, then earliest
 * expiry, none last, then oldest), insufficient credits holding nothing,
 * CONCURRENT reserves never overdrawing, both idempotencies (the header and
 * the reservation's own key), settle and release idempotent by state, lapsed
 * holds released on read before the sweep and recorded by it, `oxy_account`
 * and `lookup_key` on the reads, merchant scoping, and the events.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import { createGateway, type Gateway } from '../../server';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { customers } from '../../db/schema';
import { configureBillingEngine } from '../../services/billingEngine/runtime';
import { expireLapsedCreditReservations } from '../../services/billingEngine/creditReservations';
import {
  gatewayDb,
  POSTGRES_TESTS_ENABLED,
  resetGatewayTables,
  seedMerchant,
  storedEvents,
  useGatewayDatabase,
} from '../../__tests__/helpers/gatewayTestDatabase';
import { must } from '../../__tests__/helpers/must';

// biome-ignore lint/suspicious/noExplicitAny: wire JSON read by many assertions
type Json = Record<string, any>;

const APP = 'app_credit_reservations';
const OTHER_APP = 'app_credit_reservations_other';
let appId = APP;
/** The Oxy account the request acts for (`X-Oxy-User-Id`, verified by Oxy), if any. */
let actingFor: string | undefined;
let gateway: Gateway | undefined;
let baseUrl = '';
let merchant: MerchantRow;

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId,
    appName: 'credit reservations',
    scopes: ['payments:read', 'payments:write'],
    credentialId: 'c',
    ownerAccountId: 'owner',
    environment: 'development',
    tier: 'external',
  };
  if (actingFor !== undefined) {
    (req as OxyAuthRequest).serviceActingAs = {
      userId: actingFor,
      authority: 'external',
      scopes: ['payments:read', 'payments:write'],
    };
  }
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
  return ok('POST', '/v1/test_helpers/test_clocks', { frozen_time: at, name: 'credit holds' });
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

let keys = 0;
function reserveCall(customer: string, type: string, amount: string, fields: Json = {}) {
  keys += 1;
  return call('POST', '/v1/billing/credit_reservations', {
    customer,
    credit_type: type,
    amount,
    idempotency_key: `turn_${keys}`,
    ...fields,
  });
}

async function reserve(
  customer: string,
  type: string,
  amount: string,
  fields: Json = {},
): Promise<Json> {
  const answer = await reserveCall(customer, type, amount, fields);
  if (answer.status !== 200)
    throw new Error(`reserve → ${answer.status} ${JSON.stringify(answer.json)}`);
  return answer.json;
}

async function balanceOf(query: string): Promise<Json> {
  return ok('GET', `/v1/billing/credit_balance_summary?${query}`);
}

async function balance(customer: string, type: string): Promise<[string, string]> {
  const summary = await balanceOf(`customer=${customer}&credit_type=${type}`);
  const only = must(summary.balances[0]) as Json;
  return [only.available_balance, only.ledger_balance];
}

/** The ledger of a reservation, oldest first, as `type grant amount`. */
async function ledgerOf(
  reservation: string,
  grantNames: Record<string, string>,
): Promise<string[]> {
  const page = await ok(
    'GET',
    `/v1/billing/credit_balance_transactions?credit_reservation=${reservation}&limit=100`,
  );
  return (page.data as Json[])
    .slice()
    .reverse()
    .map((row) => `${row.type} ${grantNames[row.credit_grant] ?? row.credit_grant} ${row.amount}`);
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

describe.skipIf(!POSTGRES_TESTS_ENABLED)('credit reservations', () => {
  beforeEach(async () => {
    appId = APP;
    actingFor = undefined;
    await resetGatewayTables();
    merchant = await seedMerchant({ oxyAppId: APP, environment: 'development' });
  });

  afterEach(() => {
    configureBillingEngine({ wallClock: () => new Date() });
  });

  test('a reserve spends by priority, then earliest expiry (none last), then oldest, one ledger row per grant', async () => {
    const clock = await clockAt(T0);
    const payer = await customerOn(clock.id);
    const type = await creditType();
    // Created in this order; spent in the order of their names.
    const fourth = await grant(payer.id, type.id, { amount: '10', priority: 50 });
    const third = await grant(payer.id, type.id, {
      amount: '10',
      priority: 50,
      expires_at: T0 + 3 * DAY,
    });
    const second = await grant(payer.id, type.id, {
      amount: '10',
      priority: 50,
      expires_at: T0 + DAY,
    });
    const fifth = await grant(payer.id, type.id, { amount: '10', priority: 50 });
    const first = await grant(payer.id, type.id, { amount: '10', priority: 10 });
    const names = {
      [first.id]: 'first',
      [second.id]: 'second',
      [third.id]: 'third',
      [fourth.id]: 'fourth',
      [fifth.id]: 'fifth',
    };
    expect(await balance(payer.id, type.id)).toEqual(['50', '50']);

    const held = await reserve(payer.id, type.id, '35');
    expect(held).toMatchObject({
      object: 'billing.credit_reservation',
      customer: payer.id,
      credit_type: type.id,
      amount: '35',
      amount_settled: null,
      status: 'held',
      expires_at: T0 + 15 * 60,
      closed_at: null,
    });
    expect(await ledgerOf(held.id, names)).toEqual([
      'reservation first 10',
      'reservation second 10',
      'reservation third 10',
      'reservation fourth 5',
    ]);
    // Held: not available, still in the ledger balance.
    expect(await balance(payer.id, type.id)).toEqual(['15', '50']);

    const next = await reserve(payer.id, type.id, '10');
    expect(await ledgerOf(next.id, names)).toEqual(['reservation fourth 5', 'reservation fifth 5']);
    expect(await balance(payer.id, type.id)).toEqual(['5', '50']);
  });

  test('a settle spends exactly what was consumed, in the order the hold was taken, and returns the rest', async () => {
    const clock = await clockAt(T0);
    const payer = await customerOn(clock.id);
    const type = await creditType();
    const a = await grant(payer.id, type.id, { amount: '30', priority: 0 });
    const b = await grant(payer.id, type.id, { amount: '100', priority: 1 });
    const names = { [a.id]: 'a', [b.id]: 'b' };

    const held = await reserve(payer.id, type.id, '50');
    expect(await balance(payer.id, type.id)).toEqual(['80', '130']);

    const settled = await ok('POST', `/v1/billing/credit_reservations/${held.id}/settle`, {
      amount: '40',
    });
    expect(settled).toMatchObject({
      status: 'settled',
      amount: '50',
      amount_settled: '40',
      closed_at: T0,
    });
    expect(await ledgerOf(held.id, names)).toEqual([
      'reservation a 30',
      'reservation b 20',
      'settlement a 30',
      'settlement b 10',
      'release b 10',
    ]);
    // 130 granted − 40 settled.
    expect(await balance(payer.id, type.id)).toEqual(['90', '90']);

    // The same settle again is answered unchanged; another amount is refused.
    const again = await call('POST', `/v1/billing/credit_reservations/${held.id}/settle`, {
      amount: '40',
    });
    expect([again.status, again.json.amount_settled]).toEqual([200, '40']);
    const other = await call('POST', `/v1/billing/credit_reservations/${held.id}/settle`, {
      amount: '41',
    });
    expect([other.status, errorOf(other).code]).toEqual([
      400,
      'credit_reservation_unexpected_state',
    ]);
    const release = await call('POST', `/v1/billing/credit_reservations/${held.id}/release`, {});
    expect([release.status, errorOf(release).code]).toEqual([
      400,
      'credit_reservation_unexpected_state',
    ]);
    expect(
      await storedEvents({ merchantId: merchant.id, type: 'billing.credit_reservation.settled' }),
    ).toHaveLength(1);

    // A settle of more than is held is refused and changes nothing; zero is a settle.
    const second = await reserve(payer.id, type.id, '5');
    const tooMuch = await call('POST', `/v1/billing/credit_reservations/${second.id}/settle`, {
      amount: '6',
    });
    expect([tooMuch.status, errorOf(tooMuch).param]).toEqual([400, 'amount']);
    expect((await ok('GET', `/v1/billing/credit_reservations/${second.id}`)).status).toBe('held');
    const zero = await ok('POST', `/v1/billing/credit_reservations/${second.id}/settle`, {
      amount: '0',
    });
    expect([zero.status, zero.amount_settled]).toEqual(['settled', '0']);
    expect(await ledgerOf(second.id, names)).toEqual(['reservation b 5', 'release b 5']);
    expect(await balance(payer.id, type.id)).toEqual(['90', '90']);
  });

  test('a release returns everything, and again answers the same reservation', async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    const g = await grant(payer.id, type.id, { amount: '20' });
    const held = await reserve(payer.id, type.id, '20');
    expect(await balance(payer.id, type.id)).toEqual(['0', '20']);
    const blocked = await reserveCall(payer.id, type.id, '1');
    expect([blocked.status, errorOf(blocked).code, errorOf(blocked).param]).toEqual([
      400,
      'insufficient_credits',
      'amount',
    ]);

    const released = await ok('POST', `/v1/billing/credit_reservations/${held.id}/release`, {});
    expect(released.status).toBe('released');
    expect(typeof released.closed_at).toBe('number');
    expect(await balance(payer.id, type.id)).toEqual(['20', '20']);
    expect(await ledgerOf(held.id, { [g.id]: 'g' })).toEqual(['reservation g 20', 'release g 20']);
    const again = await ok('POST', `/v1/billing/credit_reservations/${held.id}/release`, {});
    expect(again).toEqual(released);
    const settle = await call('POST', `/v1/billing/credit_reservations/${held.id}/settle`, {
      amount: '1',
    });
    expect([settle.status, errorOf(settle).code]).toEqual([
      400,
      'credit_reservation_unexpected_state',
    ]);
    expect(
      (await storedEvents({ merchantId: merchant.id }))
        .map(({ event }) => event.type)
        .filter((eventType) => eventType.startsWith('billing.credit_reservation.')),
    ).toEqual(['billing.credit_reservation.created', 'billing.credit_reservation.released']);
  });

  test('fewer available credits than asked hold nothing; lapsed, voided and future grants do not count', async () => {
    const clock = await clockAt(T0);
    const payer = await customerOn(clock.id);
    const type = await creditType();
    await grant(payer.id, type.id, { amount: '10' });
    await grant(payer.id, type.id, { amount: '50', effective_at: T0 + DAY });
    const voided = await grant(payer.id, type.id, { amount: '50' });
    await ok('POST', `/v1/billing/credit_grants/${voided.id}/void`, {});
    const lapsing = await grant(payer.id, type.id, { amount: '5', expires_at: T0 + 60 });

    const tooMuch = await reserveCall(payer.id, type.id, '16');
    expect([tooMuch.status, errorOf(tooMuch).code]).toEqual([400, 'insufficient_credits']);
    expect((await ok('GET', '/v1/billing/credit_reservations')).data).toEqual([]);
    expect((await ok('GET', '/v1/billing/credit_balance_transactions')).data).toEqual([]);

    // A hold on a grant that then lapses: the hold stands, the unheld rest lapses.
    const held = await reserve(payer.id, type.id, '12');
    expect(await ledgerOf(held.id, { [lapsing.id]: 'lapsing' })).toContain('reservation lapsing 5');
    // It took the lapsing grant's 5 first (earliest expiry), then 7 of the 10.
    await advance(clock.id, T0 + 60);
    expect(await balance(payer.id, type.id)).toEqual(['3', '10']);
    const settled = await ok('POST', `/v1/billing/credit_reservations/${held.id}/settle`, {
      amount: '12',
    });
    expect(settled.amount_settled).toBe('12');
    expect(await balance(payer.id, type.id)).toEqual(['3', '3']);
    await advance(clock.id, T0 + DAY);
    expect(await balance(payer.id, type.id)).toEqual(['53', '53']);
  });

  test('concurrent reserves never overdraw: the grants are locked, the second reads after the first', async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    const grants = [
      await grant(payer.id, type.id, { amount: '40', priority: 0 }),
      await grant(payer.id, type.id, { amount: '35', priority: 1 }),
      await grant(payer.id, type.id, { amount: '25', priority: 2 }),
    ];
    // 30 reserves of 7 at once against 100: exactly 14 can be held.
    const answers = await Promise.all(
      Array.from({ length: 30 }, () => reserveCall(payer.id, type.id, '7')),
    );
    const held = answers.filter((answer) => answer.status === 200);
    const refused = answers.filter((answer) => answer.status !== 200);
    expect(held).toHaveLength(14);
    for (const answer of refused) expect(errorOf(answer).code).toBe('insufficient_credits');
    expect(await balance(payer.id, type.id)).toEqual(['2', '100']);

    // No grant holds more than it has.
    for (const g of grants) {
      const rows = await ok(
        'GET',
        `/v1/billing/credit_balance_transactions?credit_grant=${g.id}&limit=100`,
      );
      const total = (rows.data as Json[]).reduce((sum, row) => sum + BigInt(row.amount), 0n);
      expect(total <= BigInt(g.amount)).toBe(true);
    }

    // Concurrent settles and releases with new reserves stay exact too.
    const closing = held.map((answer, index) =>
      index % 2 === 0
        ? call('POST', `/v1/billing/credit_reservations/${answer.json.id}/settle`, { amount: '3' })
        : call('POST', `/v1/billing/credit_reservations/${answer.json.id}/release`, {}),
    );
    const more = Array.from({ length: 10 }, () => reserveCall(payer.id, type.id, '9'));
    const results = await Promise.all([...closing, ...more]);
    expect(results.slice(0, held.length).every((answer) => answer.status === 200)).toBe(true);
    const moreHeld = results.slice(held.length).filter((answer) => answer.status === 200).length;
    // 7 settles of 3 spent 21; what is held now is 9 per new hold.
    const [available, ledger] = await balance(payer.id, type.id);
    expect(ledger).toBe('79');
    expect(BigInt(available)).toBe(79n - 9n * BigInt(moreHeld));
    expect(BigInt(available) >= 0n).toBe(true);
  });

  test('a reserve retried with its idempotency_key returns its reservation, never a second hold', async () => {
    const payer = await customerOn(null);
    const other = await customerOn(null);
    const type = await creditType();
    await grant(payer.id, type.id, { amount: '10' });
    await grant(other.id, type.id, { amount: '10' });
    const body = {
      customer: payer.id,
      credit_type: type.id,
      amount: '6',
      idempotency_key: 'turn_abc',
    };

    const first = await ok('POST', '/v1/billing/credit_reservations', body);
    // A retry after a lost answer (no Idempotency-Key header): the same reservation.
    const retry = await ok('POST', '/v1/billing/credit_reservations', body);
    expect(retry.id).toBe(first.id);
    // Even once settled, and even when the balance could not hold it again.
    await ok('POST', `/v1/billing/credit_reservations/${first.id}/settle`, { amount: '6' });
    const afterSettle = await ok('POST', '/v1/billing/credit_reservations', body);
    expect([afterSettle.id, afterSettle.status]).toEqual([first.id, 'settled']);
    expect(await balance(payer.id, type.id)).toEqual(['4', '4']);

    // The key names that unit of work: another amount, customer or type is refused.
    for (const changed of [
      { ...body, amount: '5' },
      { ...body, customer: other.id },
      { ...body, credit_type: (await creditType('other_credit')).id },
    ]) {
      const answer = await call('POST', '/v1/billing/credit_reservations', changed);
      expect([answer.status, errorOf(answer).code, errorOf(answer).param]).toEqual([
        400,
        'credit_reservation_key_reused',
        'idempotency_key',
      ]);
    }
    // Concurrent first attempts with one key: one hold.
    const racing = { ...body, idempotency_key: 'turn_race', amount: '1' };
    const raced = await Promise.all(
      Array.from({ length: 8 }, () => call('POST', '/v1/billing/credit_reservations', racing)),
    );
    expect(new Set(raced.map((answer) => answer.json.id)).size).toBe(1);
    expect(await balance(payer.id, type.id)).toEqual(['3', '4']);
    expect(
      await storedEvents({ merchantId: merchant.id, type: 'billing.credit_reservation.created' }),
    ).toHaveLength(2);

    // The Idempotency-Key header replays the answer too.
    const headers = { 'Idempotency-Key': 'reserve-header-1' };
    const viaHeader = { ...body, idempotency_key: 'turn_header', amount: '1' };
    const h1 = await call('POST', '/v1/billing/credit_reservations', viaHeader, headers);
    const h2 = await call('POST', '/v1/billing/credit_reservations', viaHeader, headers);
    expect(h2.json).toEqual(h1.json);
    expect(await balance(payer.id, type.id)).toEqual(['2', '4']);
  });

  test('a lapsed hold is back on every read before the sweep, and the sweep records it expired', async () => {
    let now = Date.UTC(2027, 5, 1, 12);
    configureBillingEngine({ wallClock: () => new Date(now) });
    const payer = await customerOn(null);
    const type = await creditType();
    const g = await grant(payer.id, type.id, { amount: '10' });
    const held = await reserve(payer.id, type.id, '8', { expires_at: now / 1000 + 600 });
    expect(await balance(payer.id, type.id)).toEqual(['2', '10']);

    now += 600_000;
    // The reads, with nothing written yet.
    expect(await balance(payer.id, type.id)).toEqual(['10', '10']);
    expect(await ok('GET', `/v1/billing/credit_reservations/${held.id}`)).toMatchObject({
      status: 'expired',
      closed_at: held.expires_at,
    });
    expect(await ledgerOf(held.id, { [g.id]: 'g' })).toEqual(['reservation g 8']);

    // A release now finds it lapsed: the expiry is recorded and answered.
    const late = await ok('POST', `/v1/billing/credit_reservations/${held.id}/release`, {});
    expect([late.status, late.closed_at]).toEqual(['expired', held.expires_at]);
    expect(await ledgerOf(held.id, { [g.id]: 'g' })).toEqual(['reservation g 8', 'release g 8']);
    const expiredEvents = await storedEvents({
      merchantId: merchant.id,
      type: 'billing.credit_reservation.expired',
    });
    expect(expiredEvents).toHaveLength(1);
    expect(must(expiredEvents[0]).event.data.object).toMatchObject({
      id: held.id,
      status: 'expired',
      closed_at: held.expires_at,
    });

    // A reserve closes the lapsed holds it finds before counting.
    const second = await reserve(payer.id, type.id, '9', { expires_at: now / 1000 + 60 });
    now += 60_000;
    const third = await reserve(payer.id, type.id, '10');
    expect((await ok('GET', `/v1/billing/credit_reservations/${second.id}`)).status).toBe(
      'expired',
    );
    expect(
      await storedEvents({ merchantId: merchant.id, type: 'billing.credit_reservation.expired' }),
    ).toHaveLength(2);
    // Releasing a lapsed hold answers it expired, unchanged.
    expect(
      (await ok('POST', `/v1/billing/credit_reservations/${second.id}/release`, {})).status,
    ).toBe('expired');
    expect(third.status).toBe('held');
  });

  test('a settle of a lapsed hold debits the balance now, by the spending order, or debits nothing', async () => {
    let now = Date.UTC(2027, 5, 1, 12);
    configureBillingEngine({ wallClock: () => new Date(now) });
    const payer = await customerOn(null);
    const type = await creditType();
    const a = await grant(payer.id, type.id, { amount: '6', priority: 0 });
    const b = await grant(payer.id, type.id, { amount: '10', priority: 1 });
    const names = { [a.id]: 'a', [b.id]: 'b' };
    const held = await reserve(payer.id, type.id, '8', { expires_at: now / 1000 + 60 });
    now += 60_000;

    // Lapsed and unswept: the expiry is recorded, then 7 debited from a, then b.
    const settled = await ok('POST', `/v1/billing/credit_reservations/${held.id}/settle`, {
      amount: '7',
    });
    expect(settled).toMatchObject({
      status: 'settled',
      amount: '8',
      amount_settled: '7',
      closed_at: now / 1000,
    });
    expect(await ledgerOf(held.id, names)).toEqual([
      'reservation a 6',
      'reservation b 2',
      'release a 6',
      'release b 2',
      'debit a 6',
      'debit b 1',
    ]);
    expect(await balance(payer.id, type.id)).toEqual(['9', '9']);
    const types = (await storedEvents({ merchantId: merchant.id }))
      .map(({ event }) => event.type)
      .filter((eventType) => eventType.startsWith('billing.credit_reservation.'));
    expect(types).toEqual([
      'billing.credit_reservation.created',
      'billing.credit_reservation.expired',
      'billing.credit_reservation.settled',
    ]);
    // Idempotent by state, like any settle.
    const again = await ok('POST', `/v1/billing/credit_reservations/${held.id}/settle`, {
      amount: '7',
    });
    expect(again).toEqual(settled);

    // Already swept, and the balance does not cover it: nothing is debited.
    const second = await reserve(payer.id, type.id, '9', { expires_at: now / 1000 + 60 });
    now += 60_000;
    // Recorded expired (by its release) before the settle comes.
    await ok('POST', `/v1/billing/credit_reservations/${second.id}/release`, {});
    const spender = await reserve(payer.id, type.id, '5');
    const uncovered = await call('POST', `/v1/billing/credit_reservations/${second.id}/settle`, {
      amount: '9',
    });
    expect([uncovered.status, errorOf(uncovered).code, errorOf(uncovered).param]).toEqual([
      400,
      'insufficient_credits',
      'amount',
    ]);
    expect((await ok('GET', `/v1/billing/credit_reservations/${second.id}`)).status).toBe(
      'expired',
    );
    expect(await balance(payer.id, type.id)).toEqual(['4', '9']);
    // Once the other hold is released, the same settle is covered.
    await ok('POST', `/v1/billing/credit_reservations/${spender.id}/release`, {});
    const covered = await ok('POST', `/v1/billing/credit_reservations/${second.id}/settle`, {
      amount: '9',
    });
    expect([covered.status, covered.amount_settled]).toEqual(['settled', '9']);
    expect(await balance(payer.id, type.id)).toEqual(['0', '0']);
    // Nothing is left to reserve.
    const third = await reserveCall(payer.id, type.id, '1');
    expect(errorOf(third).code).toBe('insufficient_credits');
  });

  test('a settle debit and a reserve racing for the same credits never overdraw', async () => {
    let now = Date.UTC(2027, 5, 1, 12);
    configureBillingEngine({ wallClock: () => new Date(now) });
    const payer = await customerOn(null);
    const type = await creditType();
    await grant(payer.id, type.id, { amount: '12', priority: 0 });
    await grant(payer.id, type.id, { amount: '8', priority: 1 });
    // Five holds of 4 that lapse: all 20 credits are back.
    const lapsed: Json[] = [];
    for (let index = 0; index < 5; index += 1) {
      lapsed.push(await reserve(payer.id, type.id, '4', { expires_at: now / 1000 + 60 }));
    }
    now += 60_000;
    expect(await balance(payer.id, type.id)).toEqual(['20', '20']);
    // Five debits of 4 and five reserves of 4, all at once: at most five fit. (A
    // lapsed hold a racing settle has locked still counts as held for a write,
    // which only errs towards refusing.)
    const answers = await Promise.all([
      ...lapsed.map((row) =>
        call('POST', `/v1/billing/credit_reservations/${row.id}/settle`, { amount: '4' }),
      ),
      ...Array.from({ length: 5 }, () => reserveCall(payer.id, type.id, '4')),
    ]);
    const succeeded = answers.filter((answer) => answer.status === 200).length;
    expect(succeeded).toBeGreaterThan(0);
    expect(succeeded).toBeLessThanOrEqual(5);
    for (const answer of answers.filter((each) => each.status !== 200)) {
      expect(errorOf(answer).code).toBe('insufficient_credits');
    }
    const debits = answers.slice(0, 5).filter((answer) => answer.status === 200).length;
    expect(await balance(payer.id, type.id)).toEqual([
      String(20 - 4 * succeeded),
      String(20 - 4 * debits),
    ]);
    // Afterwards, every refused debit is covered again by what is left.
    for (const [index, answer] of answers.slice(0, 5).entries()) {
      if (answer.status === 200) continue;
      const retry = await call(
        'POST',
        `/v1/billing/credit_reservations/${must(lapsed[index]).id}/settle`,
        { amount: '4' },
      );
      expect([200, 400]).toContain(retry.status);
    }
    const [available] = await balance(payer.id, type.id);
    expect(BigInt(available) >= 0n).toBe(true);
  });

  test('a live hold is extended, at most 6 hours from now each time, recording billing.credit_reservation.updated', async () => {
    const clock = await clockAt(T0);
    const payer = await customerOn(clock.id);
    const type = await creditType();
    await grant(payer.id, type.id, { amount: '10' });
    const held = await reserve(payer.id, type.id, '4');
    expect(held.expires_at).toBe(T0 + 900);
    const extend = (id: string, expiresAt: number) =>
      call('POST', `/v1/billing/credit_reservations/${id}/extend`, { expires_at: expiresAt });

    const extended = await extend(held.id, T0 + 6 * 3600);
    expect([extended.status, extended.json.expires_at, extended.json.status]).toEqual([
      200,
      T0 + 6 * 3600,
      'held',
    ]);
    const updated = await storedEvents({
      merchantId: merchant.id,
      type: 'billing.credit_reservation.updated',
    });
    expect(updated).toHaveLength(1);
    expect(must(updated[0]).event.data.previous_attributes).toEqual({ expires_at: T0 + 900 });
    // The same expires_at again: unchanged, no second event.
    const same = await extend(held.id, T0 + 6 * 3600);
    expect([same.status, same.json.updated]).toEqual([200, extended.json.updated]);
    expect(
      await storedEvents({ merchantId: merchant.id, type: 'billing.credit_reservation.updated' }),
    ).toHaveLength(1);
    // Earlier than the current expiry, or beyond 6 hours from now: refused.
    const shorter = await extend(held.id, T0 + 3600);
    expect([shorter.status, errorOf(shorter).param]).toEqual([400, 'expires_at']);
    const tooFar = await extend(held.id, T0 + 6 * 3600 + 1);
    expect([tooFar.status, errorOf(tooFar).param]).toEqual([400, 'expires_at']);
    // The bound counts from now: later, the hold can go past its first 6 hours.
    await advance(clock.id, T0 + 5 * 3600);
    const later = await extend(held.id, T0 + 11 * 3600);
    expect([later.status, later.json.expires_at]).toEqual([200, T0 + 11 * 3600]);
    expect(await balance(payer.id, type.id)).toEqual(['6', '10']);

    // Settled, released and expired holds are not extended.
    await ok('POST', `/v1/billing/credit_reservations/${held.id}/settle`, { amount: '1' });
    const settled = await extend(held.id, T0 + 12 * 3600);
    expect([settled.status, errorOf(settled).code]).toEqual([
      400,
      'credit_reservation_unexpected_state',
    ]);
    const released = await reserve(payer.id, type.id, '1');
    await ok('POST', `/v1/billing/credit_reservations/${released.id}/release`, {});
    expect(errorOf(await extend(released.id, T0 + 6 * 3600)).code).toBe(
      'credit_reservation_unexpected_state',
    );
    const lapsing = await reserve(payer.id, type.id, '1', { expires_at: T0 + 5 * 3600 + 60 });
    await advance(clock.id, T0 + 5 * 3600 + 60);
    const lapsed = await extend(lapsing.id, T0 + 6 * 3600);
    expect([lapsed.status, errorOf(lapsed).code]).toEqual([
      400,
      'credit_reservation_unexpected_state',
    ]);
    expect((await ok('GET', `/v1/billing/credit_reservations/${lapsing.id}`)).status).toBe(
      'expired',
    );
  });

  test("the scheduler's pass expires lapsed holds on the customer's clock", async () => {
    const clock = await clockAt(T0);
    const payer = await customerOn(clock.id);
    const type = await creditType();
    await grant(payer.id, type.id, { amount: '10' });
    const short = await reserve(payer.id, type.id, '4', { expires_at: T0 + 300 });
    const long = await reserve(payer.id, type.id, '5', { expires_at: T0 + 6 * 3600 });
    const tooLong = await reserveCall(payer.id, type.id, '1', { expires_at: T0 + 6 * 3600 + 1 });
    expect([tooLong.status, errorOf(tooLong).param]).toEqual([400, 'expires_at']);
    const past = await reserveCall(payer.id, type.id, '1', { expires_at: T0 });
    expect([past.status, errorOf(past).param]).toEqual([400, 'expires_at']);

    // Advancing the clock runs the engine's passes for it.
    await advance(clock.id, T0 + 300);
    expect((await ok('GET', `/v1/billing/credit_reservations/${short.id}`)).status).toBe('expired');
    expect(
      await storedEvents({ merchantId: merchant.id, type: 'billing.credit_reservation.expired' }),
    ).toHaveLength(1);
    expect((await ok('GET', `/v1/billing/credit_reservations/${long.id}`)).status).toBe('held');
    expect(await balance(payer.id, type.id)).toEqual(['5', '10']);
    // Nothing more is due; a second pass changes nothing.
    expect(await expireLapsedCreditReservations({ testClockId: clock.id })).toBe(0);
    const list = await ok('GET', '/v1/billing/credit_reservations?status=expired');
    expect((list.data as Json[]).map((row) => row.id)).toEqual([short.id]);
  });

  test('the balance and a reserve take oxy_account instead of customer, and a credit type by lookup_key', async () => {
    const payer = await customerOn(null);
    await gatewayDb()
      .update(customers)
      .set({ oxyAccountId: 'oxy_acct_1' })
      .where(eq(customers.publicId, payer.id));
    const type = await creditType('gemies_credit');
    await grant(payer.id, type.id, { amount: '25' });

    expect(await balanceOf('oxy_account=oxy_acct_1&credit_type=gemies_credit')).toEqual({
      object: 'billing.credit_balance_summary',
      livemode: false,
      customer: payer.id,
      balances: [{ credit_type: type.id, available_balance: '25', ledger_balance: '25' }],
    });
    // Reserving by oxy_account needs the request to act for that person.
    const reserveByAccount = {
      oxy_account: 'oxy_acct_1',
      credit_type: 'gemies_credit',
      amount: '5',
      idempotency_key: 'turn_oxy',
    };
    const notActing = await call('POST', '/v1/billing/credit_reservations', reserveByAccount);
    expect([notActing.status, errorOf(notActing).type, errorOf(notActing).param]).toEqual([
      403,
      'permission_error',
      'oxy_account',
    ]);
    actingFor = 'oxy_acct_2';
    const actingForAnother = await call(
      'POST',
      '/v1/billing/credit_reservations',
      reserveByAccount,
    );
    expect([actingForAnother.status, errorOf(actingForAnother).param]).toEqual([
      403,
      'oxy_account',
    ]);
    expect((await ok('GET', '/v1/billing/credit_reservations')).data).toEqual([]);
    actingFor = 'oxy_acct_1';
    const held = await ok('POST', '/v1/billing/credit_reservations', {
      oxy_account: 'oxy_acct_1',
      credit_type: 'gemies_credit',
      amount: '5',
      idempotency_key: 'turn_oxy',
    });
    expect([held.customer, held.credit_type]).toEqual([payer.id, type.id]);
    expect((await balanceOf('oxy_account=oxy_acct_1')).balances).toEqual([
      { credit_type: type.id, available_balance: '20', ledger_balance: '25' },
    ]);

    // By customer, acting for nobody: unchanged.
    actingFor = undefined;
    const byCustomer = await reserve(payer.id, type.id, '1');
    expect(byCustomer.customer).toBe(payer.id);
    actingFor = 'oxy_nobody';

    // An account with no customer has zero credits, and cannot reserve any.
    expect(await balanceOf('oxy_account=oxy_nobody&credit_type=gemies_credit')).toEqual({
      object: 'billing.credit_balance_summary',
      livemode: false,
      customer: null,
      balances: [{ credit_type: type.id, available_balance: '0', ledger_balance: '0' }],
    });
    expect((await balanceOf('oxy_account=oxy_nobody')).balances).toEqual([]);
    const nobody = await call('POST', '/v1/billing/credit_reservations', {
      oxy_account: 'oxy_nobody',
      credit_type: 'gemies_credit',
      amount: '1',
      idempotency_key: 'turn_nobody',
    });
    expect([nobody.status, errorOf(nobody).code]).toEqual([400, 'insufficient_credits']);

    // Exactly one of customer and oxy_account; an unknown type is named.
    const both = await call(
      'GET',
      `/v1/billing/credit_balance_summary?customer=${payer.id}&oxy_account=oxy_acct_1`,
    );
    expect([both.status, errorOf(both).param]).toEqual([400, 'oxy_account']);
    const neither = await call('POST', '/v1/billing/credit_reservations', {
      credit_type: type.id,
      amount: '1',
      idempotency_key: 'turn_neither',
    });
    expect([neither.status, errorOf(neither).code]).toEqual([400, 'parameter_missing']);
    const unknownType = await call(
      'GET',
      '/v1/billing/credit_balance_summary?oxy_account=oxy_acct_1&credit_type=nope',
    );
    expect([unknownType.status, errorOf(unknownType).param]).toEqual([400, 'credit_type']);
  });

  test("another merchant can neither read nor move a merchant's reservations and ledger", async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    await grant(payer.id, type.id, { amount: '10' });
    const held = await reserve(payer.id, type.id, '3');
    const ledger = await ok('GET', '/v1/billing/credit_balance_transactions');
    const row = must((ledger.data as Json[])[0]);

    await seedMerchant({ oxyAppId: OTHER_APP, environment: 'development' });
    appId = OTHER_APP;
    const theirs = await customerOn(null);
    expect((await call('GET', `/v1/billing/credit_reservations/${held.id}`)).status).toBe(404);
    expect(
      (await call('POST', `/v1/billing/credit_reservations/${held.id}/settle`, { amount: '1' }))
        .status,
    ).toBe(404);
    expect(
      (await call('POST', `/v1/billing/credit_reservations/${held.id}/release`, {})).status,
    ).toBe(404);
    expect((await call('GET', `/v1/billing/credit_balance_transactions/${row.id}`)).status).toBe(
      404,
    );
    expect((await ok('GET', '/v1/billing/credit_reservations')).data).toEqual([]);
    expect((await ok('GET', '/v1/billing/credit_balance_transactions')).data).toEqual([]);
    const spendTheirs = await reserveCall(payer.id, type.id, '1');
    expect([spendTheirs.status, errorOf(spendTheirs).param]).toEqual([400, 'customer']);
    const theirType = await reserveCall(theirs.id, type.id, '1');
    expect([theirType.status, errorOf(theirType).param]).toEqual([400, 'credit_type']);
    // A key is per merchant: the same key is free here.
    const mine = await creditType();
    await grant(theirs.id, mine.id, { amount: '1' });
    const sameKey = await call('POST', '/v1/billing/credit_reservations', {
      customer: theirs.id,
      credit_type: mine.id,
      amount: '1',
      idempotency_key: held.idempotency_key,
    });
    expect(sameKey.status).toBe(200);

    appId = APP;
    expect((await ok('GET', `/v1/billing/credit_reservations/${held.id}`)).status).toBe('held');
    expect(
      (await ok('GET', `/v1/billing/credit_balance_transactions/${row.id}`)).credit_reservation,
    ).toBe(held.id);
  });

  test('the ledger lists by customer, type, grant and reservation, newest first, and expands its customer', async () => {
    const payer = await customerOn(null);
    const type = await creditType();
    const g = await grant(payer.id, type.id, { amount: '10' });
    const a = await reserve(payer.id, type.id, '2');
    const b = await reserve(payer.id, type.id, '3');
    await ok('POST', `/v1/billing/credit_reservations/${b.id}/settle`, { amount: '3' });
    const byCustomer = await ok(
      'GET',
      `/v1/billing/credit_balance_transactions?customer=${payer.id}&credit_type=${type.id}`,
    );
    expect((byCustomer.data as Json[]).map((row) => `${row.type} ${row.amount}`)).toEqual([
      'settlement 3',
      'reservation 3',
      'reservation 2',
    ]);
    const byGrant = await ok('GET', `/v1/billing/credit_balance_transactions?credit_grant=${g.id}`);
    expect(byGrant.data).toHaveLength(3);
    const expanded = await ok('GET', `/v1/billing/credit_reservations/${a.id}?expand[]=customer`);
    expect(expanded.customer.id).toBe(payer.id);
    const unknown = await call(
      'GET',
      '/v1/billing/credit_balance_transactions?credit_grant=credgr_nope',
    );
    expect([unknown.status, errorOf(unknown).param]).toEqual([400, 'credit_grant']);
    const listed = await ok(
      'GET',
      `/v1/billing/credit_reservations?customer=${payer.id}&status=held`,
    );
    expect((listed.data as Json[]).map((row) => row.id)).toEqual([a.id]);
  });

  test('a webhook endpoint can subscribe to the credit reservation events', async () => {
    const types = [
      'billing.credit_reservation.created',
      'billing.credit_reservation.updated',
      'billing.credit_reservation.settled',
      'billing.credit_reservation.released',
      'billing.credit_reservation.expired',
    ];
    const endpoint = await ok('POST', '/v1/webhook_endpoints', {
      url: 'https://example.test/hooks',
      enabled_events: types,
    });
    expect(endpoint.enabled_events).toEqual(types);
  });
});
