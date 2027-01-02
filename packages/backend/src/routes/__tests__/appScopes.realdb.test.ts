/**
 * First-party app scopes on the Oxy merchant (ADR 0027 D2 and D3, oxy ADR
 * 0076), over HTTP through the real gateway and Orbit's dashboard against a
 * real Postgres, with only Oxy's verified service principal stubbed: a
 * workload whose live introspection carries `commerce: { merchant: 'oxy',
 * app }`, or none.
 *
 * Pinned: a scoped caller resolves to the Oxy merchant of its own environment
 * and an unscoped one exactly as before; a declaration that is not a
 * first-party one selling on `oxy` is refused; two scopes cannot see or touch
 * each other's products, prices, credit types, grants, reservations,
 * checkouts, entitlements, subscriptions or invoices; customers are shared
 * and read-only; everything else on the merchant is refused; the catalog
 * review still refuses a scoped price write; and one app's idempotency key
 * never replays another's answer. Every route a scope reaches, and every one
 * it does not, is walked in `appScopeCoverage.test.ts`.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { etc, getPublicKey, signAsync } from '@noble/secp256k1';
import { merchantHasCardSeller } from '../../db/accounts/connectedAccountRepository';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { decideChargeRouting } from '../../services/money/chargeRouting';
import { getDb } from '../../db/postgres';
import { insertReceiveKey } from '../../db/social/receiveKey';
import {
  IdentityDocumentUnavailableError,
  useIdentityKeyResolver,
} from '../../services/socialReceive';
import type { Server } from 'node:http';
import express from 'express';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest, ServiceApp } from '@oxy.so/core/server';
import { OXY_MERCHANT_APPLICATION_ID } from '@peable.to/contracts/vocabulary';
import { createGateway, type Gateway } from '../../server';
import { recordEvent } from '../../services/events';
import { webhookDeliveries } from '../../db/schema';
import { createDashboardRouter } from '../dashboard';
import { requestIdMiddleware } from '../../lib/requestId';
import { stubOxyAccess } from '../../__tests__/helpers/oxyAccessStub';
import {
  POSTGRES_TESTS_ENABLED,
  resetGatewayTables,
  seedMerchant,
  useGatewayDatabase,
  gatewayDb,
} from '../../__tests__/helpers/gatewayTestDatabase';

setDefaultTimeout(30_000);

// biome-ignore lint/suspicious/noExplicitAny: wire JSON read by many assertions
type Json = Record<string, any>;

const THIRD_PARTY_APP = 'app_third_party_shop';
const ORBIT_USER = 'user_oxy_admin';

const principal = {
  credentialId: 'c',
  ownerAccountId: 'owner',
  environment: 'development',
  tier: 'internal',
  authority: 'first_party',
} as const;

/** Who calls: as `@oxy.so/core`'s `middleware.service()` hands each over. */
const CALLERS = {
  /** Gemies' workload: its registry declares `commerce: { merchant: 'oxy', app: 'gemies' }`. */
  gemies: {
    ...principal,
    appId: 'app_gemies',
    appName: 'Gemies',
    commerce: { merchant: 'oxy' as const, app: 'gemies' },
  },
  mention: {
    ...principal,
    appId: 'app_mention',
    appName: 'Mention',
    commerce: { merchant: 'oxy' as const, app: 'mention' },
  },
  /** The Oxy application's own workload: the merchant itself, no scope. */
  oxy: { ...principal, appId: OXY_MERCHANT_APPLICATION_ID, appName: 'Oxy' },
  /** A third party's Console credential: its own merchant, as ever. */
  thirdParty: {
    appId: THIRD_PARTY_APP,
    appName: 'Shop',
    scopes: ['payments:read', 'payments:write'],
    credentialId: 'c',
    ownerAccountId: 'shop_owner',
    environment: 'development',
    tier: 'external',
  },
  /** Gemies' workload in production, where no Oxy merchant is seeded. */
  gemiesLive: {
    ...principal,
    appId: 'app_gemies',
    appName: 'Gemies',
    environment: 'production',
    commerce: { merchant: 'oxy' as const, app: 'gemies' },
  },
} satisfies Record<string, ServiceApp>;

/** Declarations core never hands over, asserted again by Peable all the same. */
const FORGED = {
  otherMerchant: { ...CALLERS.gemies, commerce: { merchant: 'acme', app: 'gemies' } },
  badSlug: { ...CALLERS.gemies, commerce: { merchant: 'oxy', app: 'Gemies!' } },
  external: {
    ...CALLERS.thirdParty,
    commerce: { merchant: 'oxy' as const, app: 'gemies' },
  },
} as const;

type Caller = keyof typeof CALLERS | keyof typeof FORGED;

let as: Caller = 'oxy';
let gateway: Gateway | undefined;
let baseUrl = '';
let dashboardServer: Server | undefined;
let dashboardUrl = '';
let oxyMerchant: { id: string } | undefined;

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  const caller =
    as in CALLERS ? CALLERS[as as keyof typeof CALLERS] : FORGED[as as keyof typeof FORGED];
  (req as OxyAuthRequest).serviceApp = { ...caller } as unknown as ServiceApp;
  // `X-Oxy-User-Id`, as the service middleware verifies it live with Oxy (oxy ADR 0066).
  const acting = req.header('x-test-acting-for');
  if (acting)
    (req as OxyAuthRequest).serviceActingAs = { userId: acting, authority: 'first_party' } as never;
  next();
};

interface Answer {
  readonly status: number;
  readonly json: Json;
}

async function call(
  caller: Caller,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  as = caller;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text ? (JSON.parse(text) as Json) : {} };
}

async function ok(caller: Caller, method: string, path: string, body?: unknown): Promise<Json> {
  const answer = await call(caller, method, path, body);
  if (answer.status !== 200 && answer.status !== 201) {
    throw new Error(
      `${caller} ${method} ${path} → ${answer.status} ${JSON.stringify(answer.json)}`,
    );
  }
  return answer.json;
}

function refused(answer: Answer, status: number, code: string): void {
  expect([answer.status, answer.json.error?.code]).toEqual([status, code]);
}

const ids = (list: Json) => (list.data as Json[]).map((object) => object.id).sort();
const search = (resource: string) =>
  `/v1/${resource}/search?query=${encodeURIComponent('created>0')}`;

async function orbit(
  method: string,
  path: string,
  body?: unknown,
  app = OXY_MERCHANT_APPLICATION_ID,
) {
  const join = path.includes('?') ? '&' : '?';
  const response = await fetch(
    `${dashboardUrl}/v1/dashboard/applications/${app}${path}${join}environment=development`,
    {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
  );
  return { status: response.status, json: (await response.json()) as Json };
}

/** A product of `caller` with one monthly price. */
async function plan(
  caller: Caller,
  name: string,
  amount = '500',
): Promise<{ product: Json; price: Json }> {
  const product = await ok(caller, 'POST', '/v1/products', { name });
  const price = await ok(caller, 'POST', '/v1/prices', {
    product: product.id,
    currency: 'EUR',
    unit_amount: amount,
    recurring: { interval: 'month' },
  });
  return { product, price };
}

/** Open a FairCoin seller named `ref` as `caller`. */
const open = (caller: Caller, ref: string, extra: Json = {}) =>
  call(
    caller,
    'POST',
    '/v1/connected_accounts',
    { external_ref: ref, faircoin: { network: 'testnet', oxy_user_id: 'creator-1' }, ...extra },
    { 'Idempotency-Key': `open-${caller}-${ref}` },
  );

useGatewayDatabase();

beforeAll(() => {
  gateway = createGateway({
    requireMerchant: stubRequireMerchant,
    optionalServiceAuth: stubRequireMerchant,
    publicRateLimit: (_req, _res, next) => next(),
  });
  gateway.httpServer.listen(0);
  baseUrl = `http://127.0.0.1:${(gateway.httpServer.address() as AddressInfo).port}`;

  const app = express();
  app.use(requestIdMiddleware);
  app.use(express.json());
  app.use(
    createDashboardRouter({
      requireOxyUser: (req, _res, next) => {
        (req as OxyAuthRequest).userId = ORBIT_USER;
        (req as OxyAuthRequest).accessToken = `token-for-${ORBIT_USER}`;
        next();
      },
      access: stubOxyAccess({
        application: (userId) => (userId === ORBIT_USER ? { ownerAccountId: 'owner' } : undefined),
      }),
    }),
  );
  dashboardServer = app.listen(0);
  dashboardUrl = `http://127.0.0.1:${(dashboardServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  gateway?.io.close();
  gateway?.httpServer.close();
  dashboardServer?.close();
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('app scopes on the Oxy merchant (ADR 0027 D2)', () => {
  beforeEach(async () => {
    await resetGatewayTables();
    oxyMerchant = await seedMerchant({
      oxyAppId: OXY_MERCHANT_APPLICATION_ID,
      environment: 'development',
      firstParty: true,
    });
    await seedMerchant({ oxyAppId: THIRD_PARTY_APP, environment: 'development' });
  });

  describe('resolution', () => {
    test('a scoped caller works on the Oxy merchant, in its scope; an unscoped one as before', async () => {
      const gemies = await ok('gemies', 'POST', '/v1/products', { name: 'Gemies credits pack' });
      expect(gemies.app).toBe('gemies');
      const own = await ok('oxy', 'POST', '/v1/products', { name: 'Oxy One' });
      expect(own.app).toBeNull();
      const shop = await ok('thirdParty', 'POST', '/v1/products', { name: 'Mug' });
      expect(shop.app).toBeNull();

      // The Oxy merchant's own credential sees the whole merchant, scopes included.
      expect(ids(await ok('oxy', 'GET', '/v1/products'))).toEqual([gemies.id, own.id].sort());
      // The third party's merchant is its own, untouched by any scope.
      expect(ids(await ok('thirdParty', 'GET', '/v1/products'))).toEqual([shop.id]);
      refused(
        await call('thirdParty', 'GET', `/v1/products/${gemies.id}`),
        404,
        'resource_missing',
      );
    });

    test('the scope never comes from the body', async () => {
      const answer = await call('gemies', 'POST', '/v1/products', { name: 'X', app: 'mention' });
      refused(answer, 400, 'parameter_invalid');
      expect(answer.json.error.param).toBe('app');
      refused(
        await call('oxy', 'POST', '/v1/products', { name: 'X', app: 'gemies' }),
        400,
        'parameter_invalid',
      );
    });

    test('a scoped caller resolves in its own environment: no Oxy merchant there, no merchant', async () => {
      const answer = await call('gemiesLive', 'GET', '/v1/products');
      expect([answer.status, answer.json.error?.type]).toEqual([403, 'permission_error']);
    });

    test('a declaration that is not a first-party one selling on oxy is refused, on every kind of route', async () => {
      for (const forged of ['otherMerchant', 'badSlug', 'external'] as const) {
        refused(await call(forged, 'GET', '/v1/products'), 403, 'app_scope_forbidden');
        refused(await call(forged, 'GET', '/v1/payouts'), 403, 'app_scope_forbidden');
        refused(
          await call(forged, 'POST', '/v1/products', { name: 'X' }, { 'Idempotency-Key': 'k' }),
          403,
          'app_scope_forbidden',
        );
      }
      expect(ids(await ok('oxy', 'GET', '/v1/products'))).toEqual([]);
    });
  });

  describe('what a scope may not reach', () => {
    test('the rest of the merchant is refused with 403 app_scope_forbidden', async () => {
      const outside: [string, string, unknown?][] = [
        ['GET', '/v1/payouts'],
        ['GET', '/v1/balance'],
        ['GET', '/v1/tax/settings'],
        ['GET', '/v1/billing_settings'],
        ['POST', '/v1/billing_settings', { catalog_review: { required: false } }],
        ['GET', '/v1/webhook_deliveries'],
        ['GET', '/v1/merchants/me'],
        ['GET', '/v1/payment_intents'],
        ['GET', '/v1/charges/search?query=created>0'],
        ['GET', '/v1/refunds'],
        ['POST', '/v1/refunds/re_x', { metadata: {} }],
        ['POST', '/v1/customers', { email: 'a@example.test' }],
        ['GET', '/v1/coupons'],
        ['GET', '/v1/entitlements/features'],
        ['POST', '/v1/subscriptions', { customer: 'cus_x', items: [] }],
      ];
      for (const [method, path, body] of outside) {
        const answer = await call('gemies', method, path, body);
        expect(`${method} ${path} → ${answer.status} ${answer.json.error?.code}`).toBe(
          `${method} ${path} → 403 app_scope_forbidden`,
        );
        expect(answer.json.error.type).toBe('permission_error');
      }
      // The same routes still answer the merchant's own credential.
      expect((await call('oxy', 'GET', '/v1/billing_settings')).status).toBe(200);
      expect((await call('oxy', 'GET', '/v1/webhook_endpoints')).status).toBe(200);
    });
  });

  describe('isolation', () => {
    test('products: two scopes neither see nor touch each other', async () => {
      const g = await ok('gemies', 'POST', '/v1/products', { name: 'Gemies Pro' });
      const m = await ok('mention', 'POST', '/v1/products', { name: 'Mention Plus' });
      expect(m.app).toBe('mention');

      expect(ids(await ok('gemies', 'GET', '/v1/products'))).toEqual([g.id]);
      expect(ids(await ok('mention', 'GET', '/v1/products'))).toEqual([m.id]);
      expect(ids(await ok('gemies', 'GET', search('products')))).toEqual([g.id]);
      expect(ids(await ok('mention', 'GET', search('products')))).toEqual([m.id]);

      expect((await ok('gemies', 'GET', `/v1/products/${g.id}`)).name).toBe('Gemies Pro');
      for (const [method, body] of [
        ['GET', undefined],
        ['POST', { name: 'Taken over' }],
        ['DELETE', undefined],
      ] as const) {
        refused(
          await call('gemies', method, `/v1/products/${m.id}`, body),
          404,
          'resource_missing',
        );
      }
      expect((await ok('mention', 'GET', `/v1/products/${m.id}`)).name).toBe('Mention Plus');

      const renamed = await ok('gemies', 'POST', `/v1/products/${g.id}`, { name: 'Gemies Max' });
      expect(renamed).toMatchObject({ name: 'Gemies Max', app: 'gemies' });
      await ok('gemies', 'DELETE', `/v1/products/${g.id}`);
      expect(ids(await ok('oxy', 'GET', '/v1/products'))).toEqual([m.id]);
    });

    test('prices: only on the scope products, and only theirs are seen', async () => {
      const g = await plan('gemies', 'Gemies Pro');
      const m = await plan('mention', 'Mention Plus');

      const onOther = await call('gemies', 'POST', '/v1/prices', {
        product: m.product.id,
        currency: 'EUR',
        unit_amount: '100',
      });
      refused(onOther, 400, 'resource_missing');
      expect(onOther.json.error.param).toBe('product');

      expect(ids(await ok('gemies', 'GET', '/v1/prices'))).toEqual([g.price.id]);
      expect(ids(await ok('mention', 'GET', '/v1/prices'))).toEqual([m.price.id]);
      expect(ids(await ok('gemies', 'GET', `/v1/prices?product=${m.product.id}`))).toEqual([]);
      expect(ids(await ok('gemies', 'GET', search('prices')))).toEqual([g.price.id]);
      refused(await call('gemies', 'GET', `/v1/prices/${m.price.id}`), 404, 'resource_missing');
      refused(
        await call('gemies', 'POST', `/v1/prices/${m.price.id}`, { nickname: 'mine' }),
        404,
        'resource_missing',
      );
      const named = await ok('gemies', 'POST', `/v1/prices/${g.price.id}`, { nickname: 'monthly' });
      expect(named.nickname).toBe('monthly');
      // A price grants only the scope's own credits (ADR 0027 D6).
      await ok('mention', 'POST', '/v1/billing/credit_types', {
        lookup_key: 'mention_boost',
        name: 'Boost credits',
      });
      const othersCredits = await call('gemies', 'POST', '/v1/prices', {
        product: g.product.id,
        currency: 'EUR',
        unit_amount: '100',
        credit_grant: { credit_type: 'mention_boost', amount: '10' },
      });
      refused(othersCredits, 400, 'resource_missing');
      expect(othersCredits.json.error.param).toBe('credit_grant[credit_type]');
      await ok('gemies', 'POST', '/v1/billing/credit_types', {
        lookup_key: 'gemies_credit',
        name: 'Gemies credits',
      });
      const pack = await ok('gemies', 'POST', '/v1/prices', {
        product: g.product.id,
        currency: 'EUR',
        unit_amount: '100',
        credit_grant: { credit_type: 'gemies_credit', amount: '10' },
      });
      expect(pack.object).toBe('price');
      // Expanding a scope's price reaches only its own product.
      const expanded = await ok('gemies', 'GET', `/v1/prices/${g.price.id}?expand[]=product`);
      expect(expanded.product.app).toBe('gemies');
    });

    test('the catalog review still refuses a scoped price write (ADR 0027 D11)', async () => {
      const g = await ok('gemies', 'POST', '/v1/products', { name: 'Gemies Pro' });
      await ok('oxy', 'POST', '/v1/billing_settings', { catalog_review: { required: true } });
      refused(
        await call('gemies', 'POST', '/v1/prices', {
          product: g.id,
          currency: 'EUR',
          unit_amount: '500',
        }),
        403,
        'catalog_review_required',
      );
      refused(
        await call('gemies', 'POST', '/v1/products', {
          name: 'With a price',
          default_price_data: { currency: 'EUR', unit_amount: '500' },
        }),
        403,
        'catalog_review_required',
      );
      expect(ids(await ok('oxy', 'GET', '/v1/prices'))).toEqual([]);
    });

    test('credit types, grants, reservations and balances: each app spends only its own', async () => {
      const customer = await ok('oxy', 'POST', '/v1/customers', { email: 'p@example.test' });
      const gType = await ok('gemies', 'POST', '/v1/billing/credit_types', {
        lookup_key: 'gemies_credit',
        name: 'Gemies credits',
      });
      expect(gType.app).toBe('gemies');
      const mType = await ok('mention', 'POST', '/v1/billing/credit_types', {
        lookup_key: 'mention_boost',
        name: 'Boost credits',
      });

      expect(ids(await ok('gemies', 'GET', '/v1/billing/credit_types'))).toEqual([gType.id]);
      refused(
        await call('gemies', 'GET', `/v1/billing/credit_types/${mType.id}`),
        404,
        'resource_missing',
      );
      refused(
        await call('gemies', 'POST', `/v1/billing/credit_types/${mType.id}`, { name: 'Mine' }),
        404,
        'resource_missing',
      );

      const grant = (caller: Caller, type: string) =>
        call(caller, 'POST', '/v1/billing/credit_grants', {
          customer: customer.id,
          credit_type: type,
          amount: '100',
          category: 'paid',
        });
      // A grant on another scope's type, by id or by lookup key, is an unknown type.
      refused(await grant('gemies', mType.id), 400, 'resource_missing');
      refused(await grant('gemies', 'mention_boost'), 400, 'resource_missing');
      const gGrant = (await grant('gemies', gType.id)).json;
      const mGrant = (await grant('mention', mType.id)).json;
      expect(gGrant.object).toBe('billing.credit_grant');

      expect(ids(await ok('gemies', 'GET', '/v1/billing/credit_grants'))).toEqual([gGrant.id]);
      for (const [method, suffix, body] of [
        ['GET', '', undefined],
        ['POST', '', { metadata: { a: 'b' } }],
        ['POST', '/expire', {}],
        ['POST', '/void', {}],
      ] as const) {
        refused(
          await call('gemies', method, `/v1/billing/credit_grants/${mGrant.id}${suffix}`, body),
          404,
          'resource_missing',
        );
      }

      const reserve = (caller: Caller, type: string, key: string) =>
        call(caller, 'POST', '/v1/billing/credit_reservations', {
          customer: customer.id,
          credit_type: type,
          amount: '10',
          idempotency_key: key,
        });
      refused(await reserve('gemies', mType.id, 'g1'), 400, 'resource_missing');
      const gHold = (await reserve('gemies', gType.id, 'g2')).json;
      const mHold = (await reserve('mention', mType.id, 'm1')).json;
      expect(gHold.object).toBe('billing.credit_reservation');
      expect(ids(await ok('gemies', 'GET', '/v1/billing/credit_reservations'))).toEqual([gHold.id]);
      for (const [method, suffix, body] of [
        ['GET', '', undefined],
        ['POST', '/settle', { amount: '5' }],
        ['POST', '/extend', { expires_at: Math.floor(Date.now() / 1000) + 3600 }],
        ['POST', '/release', {}],
      ] as const) {
        refused(
          await call(
            'gemies',
            method,
            `/v1/billing/credit_reservations/${mHold.id}${suffix}`,
            body,
          ),
          404,
          'resource_missing',
        );
      }
      await ok('gemies', 'POST', `/v1/billing/credit_reservations/${gHold.id}/settle`, {
        amount: '10',
      });
      // Each app reads its own part of the ledger (coordinator, 2026-12-19).
      const gLedger = (await ok('gemies', 'GET', '/v1/billing/credit_balance_transactions'))
        .data as Json[];
      expect(gLedger.length).toBeGreaterThan(0);
      expect(gLedger.every((row) => row.credit_type === gType.id)).toBe(true);
      const mLedger = (await ok('mention', 'GET', '/v1/billing/credit_balance_transactions'))
        .data as Json[];
      expect(mLedger.every((row) => row.credit_type === mType.id)).toBe(true);
      const [mRow] = mLedger;
      if (mRow) {
        refused(
          await call('gemies', 'GET', `/v1/billing/credit_balance_transactions/${mRow.id}`),
          404,
          'resource_missing',
        );
        expect(
          (await ok('mention', 'GET', `/v1/billing/credit_balance_transactions/${mRow.id}`)).id,
        ).toBe(mRow.id);
      }

      const balances = await ok(
        'gemies',
        'GET',
        `/v1/billing/credit_balance_summary?customer=${customer.id}`,
      );
      expect(balances.balances).toEqual([
        { credit_type: gType.id, available_balance: '90', ledger_balance: '90' },
      ]);
      refused(
        await call(
          'gemies',
          'GET',
          `/v1/billing/credit_balance_summary?customer=${customer.id}&credit_type=${mType.id}`,
        ),
        400,
        'resource_missing',
      );
      // The merchant's own credential sees both.
      const all = await ok(
        'oxy',
        'GET',
        `/v1/billing/credit_balance_summary?customer=${customer.id}`,
      );
      expect(all.balances).toHaveLength(2);
    });

    test('checkout sessions: only the scope catalog, and only its sessions are seen', async () => {
      const g = await plan('gemies', 'Gemies Pro');
      const m = await plan('mention', 'Mention Plus');
      const oneTime = await ok('gemies', 'POST', '/v1/prices', {
        product: g.product.id,
        currency: 'EUR',
        unit_amount: '499',
      });
      const success = { success_url: 'https://gemies.ai/thanks' };

      const mine = await ok('gemies', 'POST', '/v1/checkout_sessions', {
        ...success,
        line_items: [{ price: oneTime.id, quantity: 1 }],
      });
      const withData = await ok('gemies', 'POST', '/v1/checkout_sessions', {
        ...success,
        line_items: [
          {
            price_data: { product: g.product.id, currency: 'EUR', unit_amount: '250' },
            quantity: 1,
          },
        ],
      });
      expect(withData.object).toBe('checkout_session');

      const other = await call('gemies', 'POST', '/v1/checkout_sessions', {
        ...success,
        line_items: [
          { price: oneTime.id, quantity: 1 },
          { price: m.price.id, quantity: 1 },
        ],
      });
      refused(other, 400, 'resource_missing');
      expect(other.json.error.param).toBe('line_items[1][price]');
      const otherData = await call('gemies', 'POST', '/v1/checkout_sessions', {
        ...success,
        line_items: [
          {
            price_data: { product: m.product.id, currency: 'EUR', unit_amount: '1' },
            quantity: 1,
          },
        ],
      });
      refused(otherData, 400, 'resource_missing');
      const inline = await call('gemies', 'POST', '/v1/checkout_sessions', {
        ...success,
        line_items: [
          {
            price_data: { product_data: { name: 'Anything' }, currency: 'EUR', unit_amount: '1' },
            quantity: 1,
          },
        ],
      });
      refused(inline, 403, 'app_scope_forbidden');
      expect(inline.json.error.param).toBe('line_items[0][price_data][product_data]');

      const theirs = await ok('mention', 'POST', '/v1/checkout_sessions', {
        ...success,
        mode: 'subscription',
        line_items: [{ price: m.price.id, quantity: 1 }],
      });
      expect((await ok('gemies', 'GET', `/v1/checkout_sessions/${mine.id}`)).id).toBe(mine.id);
      refused(
        await call('gemies', 'GET', `/v1/checkout_sessions/${theirs.id}`),
        404,
        'resource_missing',
      );
      refused(
        await call('gemies', 'POST', `/v1/checkout_sessions/${theirs.id}/expire`, {}),
        404,
        'resource_missing',
      );
      // A session the merchant's own credential opened with inline lines is no scope's.
      const merchants = await ok('oxy', 'POST', '/v1/checkout_sessions', {
        ...success,
        line_items: [
          {
            price_data: { product_data: { name: 'Gift' }, currency: 'EUR', unit_amount: '1' },
            quantity: 1,
          },
        ],
      });
      refused(
        await call('gemies', 'GET', `/v1/checkout_sessions/${merchants.id}`),
        404,
        'resource_missing',
      );
      const expired = await ok('gemies', 'POST', `/v1/checkout_sessions/${mine.id}/expire`, {});
      expect(expired.status).toBe('expired');
    });

    test('entitlements, subscriptions and invoices: each app reads only what its products grant and bill', async () => {
      const g = await plan('gemies', 'Gemies Pro', '900');
      const m = await plan('mention', 'Mention Plus', '400');
      // Features and their attachments are Orbit's catalog: the merchant's own.
      const feature = async (lookupKey: string, products: string[]) => {
        const created = await ok('oxy', 'POST', '/v1/entitlements/features', {
          lookup_key: lookupKey,
          name: lookupKey,
        });
        for (const product of products) {
          await ok('oxy', 'POST', `/v1/products/${product}/features`, {
            entitlement_feature: created.id,
          });
        }
      };
      await feature('gemies_pro', [g.product.id]);
      await feature('mention_plus', [m.product.id]);
      // A bundle's feature, attached to both apps' products.
      await feature('oxy_one', [g.product.id, m.product.id]);

      const customer = await ok('oxy', 'POST', '/v1/customers', { email: 'p@example.test' });
      const subscribe = (price: string) =>
        ok('oxy', 'POST', '/v1/subscriptions', {
          customer: customer.id,
          items: [{ price }],
          collection_method: 'send_invoice',
          days_until_due: 10,
        });
      const gSub = await subscribe(g.price.id);
      const mSub = await subscribe(m.price.id);

      const active = async (caller: Caller) =>
        (
          (await ok(caller, 'GET', `/v1/entitlements/active_entitlements?customer=${customer.id}`))
            .data as Json[]
        )
          .map((entitlement) => entitlement.lookup_key)
          .sort();
      expect(await active('gemies')).toEqual(['gemies_pro', 'oxy_one']);
      expect(await active('mention')).toEqual(['mention_plus', 'oxy_one']);
      expect(await active('oxy')).toEqual(['gemies_pro', 'mention_plus', 'oxy_one']);

      expect(ids(await ok('gemies', 'GET', '/v1/subscriptions'))).toEqual([gSub.id]);
      expect(ids(await ok('mention', 'GET', `/v1/subscriptions?customer=${customer.id}`))).toEqual([
        mSub.id,
      ]);
      expect(ids(await ok('gemies', 'GET', search('subscriptions')))).toEqual([gSub.id]);
      expect((await ok('gemies', 'GET', `/v1/subscriptions/${gSub.id}`)).id).toBe(gSub.id);
      refused(await call('gemies', 'GET', `/v1/subscriptions/${mSub.id}`), 404, 'resource_missing');

      const gInvoices = ids(await ok('gemies', 'GET', '/v1/invoices'));
      const mInvoices = ids(await ok('mention', 'GET', '/v1/invoices'));
      expect(gInvoices).toEqual([gSub.latest_invoice]);
      expect(mInvoices).toEqual([mSub.latest_invoice]);
      expect(ids(await ok('gemies', 'GET', search('invoices')))).toEqual(gInvoices);
      expect((await ok('gemies', 'GET', `/v1/invoices/${gSub.latest_invoice}`)).id).toBe(
        gSub.latest_invoice,
      );
      refused(
        await call('gemies', 'GET', `/v1/invoices/${mSub.latest_invoice}`),
        404,
        'resource_missing',
      );

      // A subscription mixing both apps' prices is neither app's.
      const both = await ok('oxy', 'POST', '/v1/subscriptions', {
        customer: customer.id,
        items: [{ price: g.price.id }, { price: m.price.id }],
        collection_method: 'send_invoice',
        days_until_due: 10,
      });
      expect(ids(await ok('gemies', 'GET', '/v1/subscriptions'))).toEqual([gSub.id]);
      refused(await call('gemies', 'GET', `/v1/subscriptions/${both.id}`), 404, 'resource_missing');
      refused(
        await call('mention', 'GET', `/v1/invoices/${both.latest_invoice}`),
        404,
        'resource_missing',
      );

      // An app cancels its own subscription, never another app's or a mixed one
      // (coordinator, 2026-12-19); withdrawing follows the same rule.
      refused(
        await call('gemies', 'DELETE', `/v1/subscriptions/${mSub.id}`),
        404,
        'resource_missing',
      );
      refused(
        await call('gemies', 'DELETE', `/v1/subscriptions/${both.id}`),
        404,
        'resource_missing',
      );
      refused(
        await call('gemies', 'POST', `/v1/subscriptions/${mSub.id}/withdraw`, {}),
        404,
        'resource_missing',
      );
      const canceled = await ok('gemies', 'DELETE', `/v1/subscriptions/${gSub.id}`);
      expect(canceled.status).toBe('canceled');
      expect((await ok('mention', 'GET', `/v1/subscriptions/${mSub.id}`)).status).not.toBe(
        'canceled',
      );
    });

    test("a scope's checkout takes only coupons limited to its own products", async () => {
      // One-time prices: a payment-mode order.
      const oneTime = async (caller: Caller, name: string) => {
        const product = await ok(caller, 'POST', '/v1/products', { name });
        const price = await ok(caller, 'POST', '/v1/prices', {
          product: product.id,
          currency: 'EUR',
          unit_amount: '500',
        });
        return { product, price };
      };
      const g = await oneTime('gemies', 'Gemies pack');
      const m = await oneTime('mention', 'Mention boost');
      const coupon = (body: Json) => ok('oxy', 'POST', '/v1/coupons', { percent_off: 10, ...body });
      const everywhere = await coupon({});
      const gOnly = await coupon({ applies_to: { products: [g.product.id] } });
      const mOnly = await coupon({ applies_to: { products: [m.product.id] } });
      // A scoped caller may not name discounts at all (#394); the rule below is
      // the coupon's own, checked whoever creates the order.
      const created = await ok('oxy', 'POST', '/v1/checkout_sessions', {
        success_url: 'https://gemies.example/done',
        line_items: [{ price: g.price.id, quantity: 1 }],
        discounts: [{ coupon: gOnly.id }],
      });
      expect(created.discounts).toEqual([{ coupon: gOnly.id, promotion_code: null }]);
      for (const refusedCoupon of [everywhere.id, mOnly.id]) {
        const answer = await call('oxy', 'POST', '/v1/checkout_sessions', {
          success_url: 'https://gemies.example/done',
          line_items: [{ price: g.price.id, quantity: 1 }],
          discounts: [{ coupon: refusedCoupon }],
        });
        refused(answer, 400, 'coupon_not_applicable');
        expect(answer.json.error.param).toBe('discounts[0][coupon]');
      }

      // The payer typing a code on the app's own order: the same rule.
      await ok('oxy', 'POST', '/v1/promotion_codes', { coupon: everywhere.id, code: 'ALL10' });
      await ok('oxy', 'POST', '/v1/promotion_codes', { coupon: gOnly.id, code: 'GEMIES10' });
      const order = await ok('gemies', 'POST', '/v1/checkout_sessions', {
        success_url: 'https://gemies.example/done',
        line_items: [{ price: g.price.id, quantity: 1 }],
        allow_promotion_codes: true,
      });
      const secret = decodeURIComponent(String(order.url).split('#cs=')[1] ?? '');
      const typed = async (code: string) => {
        const response = await fetch(`${baseUrl}/v1/checkout_sessions/${order.id}/public`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Peable-Client-Secret': secret },
          body: JSON.stringify({ promotion_code: code }),
        });
        return { status: response.status, json: (await response.json()) as Json };
      };
      const merchantWide = await typed('ALL10');
      expect([merchantWide.status, merchantWide.json.error?.code]).toEqual([
        400,
        'promotion_code_invalid',
      ]);
      const own = await typed('GEMIES10');
      expect(own.status).toBe(200);
      expect(own.json.total_details.amount_discount).toBe('50');
    });

    test('customers are shared on the merchant and read-only to a scope', async () => {
      const customer = await ok('oxy', 'POST', '/v1/customers', { email: 'p@example.test' });
      expect(ids(await ok('gemies', 'GET', '/v1/customers'))).toEqual([customer.id]);
      expect(ids(await ok('mention', 'GET', search('customers')))).toEqual([customer.id]);
      expect((await ok('mention', 'GET', `/v1/customers/${customer.id}`)).id).toBe(customer.id);
      refused(
        await call('gemies', 'POST', `/v1/customers/${customer.id}`, { name: 'X' }),
        403,
        'app_scope_forbidden',
      );
      refused(
        await call('gemies', 'DELETE', `/v1/customers/${customer.id}`),
        403,
        'app_scope_forbidden',
      );
    });
  });

  describe('connected accounts: FairCoin sellers of a scope', () => {
    test('a scope opens FairCoin sellers under its own prefix on the Oxy merchant, and no other', async () => {
      const made = await open('mention', 'mention:creator-1');
      expect(made.status).toBe(201);
      expect(made.json).toMatchObject({
        external_ref: 'mention:creator-1',
        rails: ['faircoin'],
        // A first-party app's own people need no confirmation: active at once, never registered.
        faircoin: {
          network: 'testnet',
          status: 'active',
          oxy_user_id: 'creator-1',
          registered_at: null,
        },
      });
      // The same ref answers the same seller.
      const again = await call(
        'mention',
        'POST',
        '/v1/connected_accounts',
        {
          external_ref: 'mention:creator-1',
          faircoin: { network: 'testnet', oxy_user_id: 'creator-1' },
        },
        { 'Idempotency-Key': 'another-key' },
      );
      expect([again.status, again.json.id]).toEqual([200, made.json.id]);

      // Not under its prefix, or another scope's prefix.
      for (const ref of ['creator-1', 'gemies:creator-1', 'mentionx:creator-1']) {
        const refusedRef = await open('mention', ref);
        refused(refusedRef, 400, 'parameter_invalid');
        expect(refusedRef.json.error.param).toBe('external_ref');
      }
    });

    test('a scope has no card sellers', async () => {
      refused(
        await open('mention', 'mention:card-1', { country: 'ES', business_type: 'individual' }),
        403,
        'app_scope_forbidden',
      );
    });

    test("one scope never sees or touches another's sellers", async () => {
      const mine = (await open('mention', 'mention:creator-1')).json;
      const theirs = (await open('gemies', 'gemies:creator-1')).json;

      expect(ids(await ok('mention', 'GET', '/v1/connected_accounts'))).toEqual([mine.id]);
      expect(ids(await ok('gemies', 'GET', '/v1/connected_accounts'))).toEqual([theirs.id]);
      // The Oxy merchant's own credential sees the whole merchant.
      expect(ids(await ok('oxy', 'GET', '/v1/connected_accounts'))).toEqual(
        [mine.id, theirs.id].sort(),
      );

      await ok('mention', 'GET', `/v1/connected_accounts/${mine.id}`);
      await ok('mention', 'GET', '/v1/connected_accounts/by_ref/mention:creator-1');
      for (const [method, path, body] of [
        ['GET', `/v1/connected_accounts/${theirs.id}`],
        ['GET', '/v1/connected_accounts/by_ref/gemies:creator-1'],
        ['POST', `/v1/connected_accounts/${theirs.id}/refresh`, {}],
        [
          'POST',
          `/v1/connected_accounts/${theirs.id}/account_links`,
          {
            rail: 'faircoin',
            return_url: 'https://mention.org/settings/tips',
            refresh_url: 'https://mention.org/settings/tips',
          },
        ],
      ] as [string, string, unknown?][]) {
        expect(
          (await call('mention', method, path, body, { 'Idempotency-Key': `k-${path}` })).status,
        ).toBe(404);
      }
      // Its own seller is active already: there is nothing to confirm, so no onboarding link.
      const link = await call(
        'mention',
        'POST',
        `/v1/connected_accounts/${mine.id}/account_links`,
        {
          rail: 'faircoin',
          return_url: 'https://mention.org/settings/tips',
          refresh_url: 'https://mention.org/settings/tips',
        },
        { 'Idempotency-Key': 'link-1' },
      );
      expect(link.status).toBe(409);
    });

    test("a prefix is a name, not an owner: a seller the merchant named `mention:…` is not the app's", async () => {
      // The merchant's own credential names refs freely, this prefix included.
      const legacy = (await open('oxy', 'mention:legacy')).json;
      const mine = (await open('mention', 'mention:creator-1')).json;
      expect(legacy.external_ref).toBe('mention:legacy');
      // The merchant's own sellers still confirm from their own session.
      expect(legacy.faircoin.status).toBe('pending');

      expect(ids(await ok('mention', 'GET', '/v1/connected_accounts'))).toEqual([mine.id]);
      for (const path of [
        `/v1/connected_accounts/${legacy.id}`,
        '/v1/connected_accounts/by_ref/mention:legacy',
      ]) {
        expect((await call('mention', 'GET', path)).status).toBe(404);
      }
      // It cannot adopt it by naming it again, nor name it on a checkout.
      const adopt = await open('mention', 'mention:legacy');
      expect([adopt.status, adopt.json.error?.type]).toEqual([409, 'invalid_request_error']);
      const product = await ok('mention', 'POST', '/v1/products', { name: 'Mention tip' });
      const checkout = await call(
        'mention',
        'POST',
        '/v1/checkout_sessions',
        {
          mode: 'payment',
          ui_mode: 'embedded',
          line_items: [
            {
              quantity: 1,
              price_data: { currency: 'FAIR', unit_amount: '500000000', product: product.id },
            },
          ],
          payment_method_types: ['faircoin'],
          connected_account: legacy.id,
        },
        { 'Idempotency-Key': 'legacy-checkout' },
      );
      refused(checkout, 400, 'resource_missing');
      expect(checkout.json.error.param).toBe('connected_account');
    });

    test("the Oxy merchant's own card sale routes as its own, whatever FairCoin sellers it hosts", async () => {
      const merchant = oxyMerchant as MerchantRow;
      // A creator's tip wallet in Mention's scope, and one named by the merchant's own credential:
      // FairCoin only, so neither can take a card charge.
      await open('mention', 'mention:creator-1');
      await open('oxy', 'store:seller-1');
      expect(await merchantHasCardSeller(gatewayDb(), merchant.id)).toBe(false);
      // Before this, the first seller of either kind made every Oxy card charge that named no
      // seller (Oxy One, Mention Plus) fail with 409 "Select the seller that owns this payment",
      // which Oxy answered to the payer as 503 CHECKOUT_NOT_CONFIGURED.
      expect(await decideChargeRouting(merchant, { amount: '999' })).toBeNull();
    });

    test("a checkout names only its own scope's seller, in FairCoin only", async () => {
      const product = await ok('mention', 'POST', '/v1/products', { name: 'Mention tip' });
      const mine = (await open('mention', 'mention:creator-1')).json;
      const theirs = (await open('gemies', 'gemies:creator-1')).json;
      let attempt = 0;
      const session = (seller: string, extra: Json = {}) => {
        attempt += 1;
        return call(
          'mention',
          'POST',
          '/v1/checkout_sessions',
          {
            mode: 'payment',
            ui_mode: 'embedded',
            line_items: [
              {
                quantity: 1,
                price_data: { currency: 'FAIR', unit_amount: '500000000', product: product.id },
              },
            ],
            payment_method_types: ['faircoin'],
            connected_account: seller,
            ...extra,
          },
          { 'Idempotency-Key': `s-${attempt}` },
        );
      };

      // Another scope's seller is an unknown account.
      const other = await session(theirs.id);
      refused(other, 400, 'resource_missing');
      expect(other.json.error.param).toBe('connected_account');
      // Its own seller passes the scope with no confirmation, and is paid in FairCoin only.
      const created = await session(mine.id);
      expect([created.status, created.json.connected_account]).toEqual([201, mine.id]);
      expect(created.json.payment_method_types).toEqual(['faircoin']);
      // An account that has published no identity key has no Peable wallet: Peable never creates one,
      // so the order is refused rather than opened for nobody to pay.
      const keyless = (
        await open('mention', 'mention:keyless', {
          faircoin: { network: 'testnet', oxy_user_id: 'keyless_1' },
        })
      ).json;
      expect(keyless.faircoin.status).toBe('active');
      const noWallet = await session(keyless.id);
      refused(noWallet, 409, 'faircoin_wallet_missing');
      expect(noWallet.json.error.param).toBe('connected_account');
      // Never a card, and never a session that leaves the payment methods open.
      refused(
        await session(mine.id, { payment_method_types: ['card', 'faircoin'] }),
        403,
        'app_scope_forbidden',
      );
      refused(
        await session(mine.id, { payment_method_types: undefined }),
        403,
        'app_scope_forbidden',
      );
    });
  });

  describe('FairCoin wallets: the dedicated key of an account with no identity key', () => {
    const proofOf = async (priv: Uint8Array, account: string, publicKey: string) => {
      const digest = createHash('sha256')
        .update(`peable:receive-key:v1:${account}:${publicKey}`, 'utf8')
        .digest();
      return (await signAsync(digest, priv)).toCompactHex();
    };
    const newKey = () => {
      const priv = etc.randomBytes(32);
      return { priv, pub: etc.bytesToHex(getPublicKey(priv, true)) };
    };
    const register = (account: string | undefined, body: Json, caller: Caller = 'mention') =>
      call(caller, 'POST', '/v1/faircoin_wallets/receive_key', body, {
        'Idempotency-Key': `rk-${Math.random()}`,
        ...(account ? { 'x-test-acting-for': account } : {}),
      });
    const status = (account: string, caller: Caller = 'mention') =>
      call(caller, 'GET', `/v1/faircoin_wallets/${account}`);

    test('an account with no key is missing; its owner registers a wallet on their own device, and it is ready', async () => {
      expect((await status('keyless_a')).json).toMatchObject({ status: 'missing', source: null });
      const { priv, pub } = newKey();
      const done = await register('keyless_a', {
        public_key: pub,
        proof: await proofOf(priv, 'keyless_a', pub),
      });
      expect([done.status, done.json]).toEqual([
        201,
        { object: 'faircoin_receive_key', oxy_user_id: 'keyless_a', public_key: pub },
      ]);
      expect((await status('keyless_a')).json).toMatchObject({
        status: 'ready',
        source: 'registered',
      });
      // The same key again is the same answer; it is write-once.
      const again = await register('keyless_a', {
        public_key: pub,
        proof: await proofOf(priv, 'keyless_a', pub),
      });
      expect(again.status).toBe(200);
      const read = await call('mention', 'GET', '/v1/faircoin_wallets/receive_key', undefined, {
        'x-test-acting-for': 'keyless_a',
      });
      expect(read.json.public_key).toBe(pub);
    });

    test('Peable then pays that wallet: a FAIR checkout for the account is no longer refused', async () => {
      const { priv, pub } = newKey();
      await register('keyless_b', {
        public_key: pub,
        proof: await proofOf(priv, 'keyless_b', pub),
      });
      const product = await ok('mention', 'POST', '/v1/products', { name: 'Mention tip' });
      const seller = (
        await open('mention', 'mention:keyless_b', {
          faircoin: { network: 'testnet', oxy_user_id: 'keyless_b' },
        })
      ).json;
      const session = await call(
        'mention',
        'POST',
        '/v1/checkout_sessions',
        {
          mode: 'payment',
          ui_mode: 'embedded',
          line_items: [
            {
              quantity: 1,
              price_data: { currency: 'FAIR', unit_amount: '500000000', product: product.id },
            },
          ],
          payment_method_types: ['faircoin'],
          connected_account: seller.id,
        },
        { 'Idempotency-Key': 'rk-session' },
      );
      expect(session.status).toBe(201);
    });

    test('proof of possession binds the key to THIS account', async () => {
      const { priv, pub } = newKey();
      const forOther = await proofOf(priv, 'keyless_someone_else', pub);
      refused(
        await register('keyless_c', { public_key: pub, proof: forOther }),
        400,
        'receive_key_proof_invalid',
      );
      const stranger = newKey();
      refused(
        await register('keyless_c', {
          public_key: pub,
          proof: await proofOf(stranger.priv, 'keyless_c', pub),
        }),
        400,
        'receive_key_proof_invalid',
      );
      expect((await status('keyless_c')).json.status).toBe('missing');
    });

    test('never replaces a registered key, names it for the second device, and one key is one account', async () => {
      const first = newKey();
      const second = newKey();
      await register('keyless_d', {
        public_key: first.pub,
        proof: await proofOf(first.priv, 'keyless_d', first.pub),
      });
      const other = await register('keyless_d', {
        public_key: second.pub,
        proof: await proofOf(second.priv, 'keyless_d', second.pub),
      });
      refused(other, 409, 'receive_key_exists');
      // The second device reads the registered key and adopts it.
      const registered = await call(
        'mention',
        'GET',
        '/v1/faircoin_wallets/receive_key',
        undefined,
        {
          'x-test-acting-for': 'keyless_d',
        },
      );
      expect(registered.json.public_key).toBe(first.pub);
      refused(
        await register('keyless_e', {
          public_key: first.pub,
          proof: await proofOf(first.priv, 'keyless_e', first.pub),
        }),
        409,
        'receive_key_in_use',
      );
      expect((await status('keyless_d')).json).toMatchObject({ source: 'registered' });
    });

    test('an account with an identity key keeps it: nothing registers beside it', async () => {
      const { priv, pub } = newKey();
      refused(
        await register('creator-1', {
          public_key: pub,
          proof: await proofOf(priv, 'creator-1', pub),
        }),
        409,
        'identity_wallet_exists',
      );
      expect((await status('creator-1')).json).toMatchObject({
        status: 'ready',
        source: 'identity',
      });
    });

    test('an account Oxy cannot answer for (deleted, or Oxy down) never falls back to its registered key', async () => {
      const { pub } = newKey();
      // A key registered while the account lived; the account is gone from Oxy now.
      await insertReceiveKey(getDb(), 'gone_user', pub);
      const previous = useIdentityKeyResolver(async () => {
        throw new IdentityDocumentUnavailableError('gone_user', 404);
      });
      try {
        // Not "missing" and not "ready": Peable cannot tell, so nothing is paid and nothing is guessed.
        expect((await status('gone_user')).status).toBe(503);
        const product = await ok('mention', 'POST', '/v1/products', { name: 'Mention tip' });
        const seller = (
          await open('mention', 'mention:gone_user', {
            faircoin: { network: 'testnet', oxy_user_id: 'gone_user' },
          })
        ).json;
        const session = await call(
          'mention',
          'POST',
          '/v1/checkout_sessions',
          {
            mode: 'payment',
            ui_mode: 'embedded',
            line_items: [
              {
                quantity: 1,
                price_data: { currency: 'FAIR', unit_amount: '500000000', product: product.id },
              },
            ],
            payment_method_types: ['faircoin'],
            connected_account: seller.id,
          },
          { 'Idempotency-Key': 'gone-session' },
        );
        expect(session.status).toBe(503);
        // Registering for it is refused the same way.
        const fresh = newKey();
        expect(
          (
            await register('gone_user_2', {
              public_key: fresh.pub,
              proof: await proofOf(fresh.priv, 'gone_user_2', fresh.pub),
            })
          ).status,
        ).toBe(503);
      } finally {
        useIdentityKeyResolver(previous);
      }
    });

    test('only a scope, and only for the account it acts for', async () => {
      const { priv, pub } = newKey();
      const body = { public_key: pub, proof: await proofOf(priv, 'keyless_f', pub) };
      // No verified acting-for: there is no "own account" to register.
      expect((await register(undefined, body)).status).toBe(403);
      // Not a first-party scope: the merchant's own credential, and a third party.
      refused(await register('keyless_f', body, 'oxy'), 403, 'app_scope_forbidden');
      expect((await status('keyless_f', 'thirdParty')).status).toBe(403);
    });
  });

  describe('webhook endpoints: an app hears only its own sellers', () => {
    const hook = (caller: Caller, url: string) =>
      call(
        caller,
        'POST',
        '/v1/webhook_endpoints',
        { url, enabled_events: ['*'] },
        { 'Idempotency-Key': `hook-${caller}-${url}` },
      );
    const event = (account: string) =>
      recordEvent(gatewayDb(), {
        merchantId: (oxyMerchant as { id: string }).id,
        type: 'connected_account.updated',
        object: { id: account, object: 'connected_account' } as never,
        account,
      });
    const deliveredTo = async (): Promise<string[]> =>
      (await gatewayDb().select({ url: webhookDeliveries.url }).from(webhookDeliveries))
        .map((row) => row.url)
        .sort();

    test('is recorded under the scope, shows its secret once, and is confined to it', async () => {
      const made = await hook('mention', 'https://mention.org/webhooks/peable/tips');
      expect(made.status).toBe(200);
      expect(made.json.secret).toMatch(/^whsec_/);
      const other = (await hook('gemies', 'https://gemies.ai/hook')).json;

      expect(ids(await ok('mention', 'GET', '/v1/webhook_endpoints'))).toEqual([made.json.id]);
      expect(ids(await ok('gemies', 'GET', '/v1/webhook_endpoints'))).toEqual([other.id]);
      expect(ids(await ok('oxy', 'GET', '/v1/webhook_endpoints'))).toEqual(
        [made.json.id, other.id].sort(),
      );
      const mine = await ok('mention', 'GET', `/v1/webhook_endpoints/${made.json.id}`);
      expect(mine.secret).toBeUndefined();

      for (const [method, path, body] of [
        ['GET', `/v1/webhook_endpoints/${other.id}`],
        ['POST', `/v1/webhook_endpoints/${other.id}`, { disabled: true }],
        ['DELETE', `/v1/webhook_endpoints/${other.id}`],
        ['POST', `/v1/webhook_endpoints/${other.id}/roll_secret`, {}],
        ['POST', `/v1/webhook_endpoints/${other.id}/test`, {}],
      ] as [string, string, unknown?][]) {
        const answer = await call('mention', method, path, body, {
          'Idempotency-Key': `x-${method}-${path}`,
        });
        expect(`${method} ${path} → ${answer.status}`).toBe(`${method} ${path} → 404`);
      }
      // Untouched by the attempts.
      expect((await ok('gemies', 'GET', `/v1/webhook_endpoints/${other.id}`)).status).toBe(
        'enabled',
      );
    });

    test("an app's endpoint is sent its own sellers' events only; the merchant's own endpoint hears all", async () => {
      await hook('mention', 'https://mention.org/webhooks/peable/tips');
      await hook('gemies', 'https://gemies.ai/hook');
      await hook('oxy', 'https://oxy.so/hook');
      const mine = (await open('mention', 'mention:creator-1')).json;
      const theirs = (await open('gemies', 'gemies:creator-1')).json;

      await event(mine.id);
      expect(await deliveredTo()).toEqual([
        'https://mention.org/webhooks/peable/tips',
        'https://oxy.so/hook',
      ]);
      await event(theirs.id);
      expect(await deliveredTo()).toEqual([
        'https://gemies.ai/hook',
        'https://mention.org/webhooks/peable/tips',
        'https://oxy.so/hook',
        'https://oxy.so/hook',
      ]);
      // A seller only NAMED under the prefix is not the app's: its events stay the merchant's.
      const legacy = (await open('oxy', 'mention:legacy')).json;
      const before = (await deliveredTo()).length;
      await event(legacy.id);
      expect(await deliveredTo()).toHaveLength(before + 1);
      expect((await deliveredTo()).filter((url) => url === 'https://oxy.so/hook')).toHaveLength(3);
      // An event about no seller reaches only the merchant's own endpoint.
      await recordEvent(gatewayDb(), {
        merchantId: (oxyMerchant as { id: string }).id,
        type: 'customer.created',
        object: { id: 'cus_x', object: 'customer' } as never,
      });
      expect((await deliveredTo()).filter((url) => url === 'https://oxy.so/hook')).toHaveLength(4);
      expect((await deliveredTo()).filter((url) => url !== 'https://oxy.so/hook')).toHaveLength(2);
    });
  });

  test("one app's idempotency key never replays another app's answer", async () => {
    const key = { 'Idempotency-Key': 'create-plus-v1' };
    const body = { name: 'Plus' };
    const g = await call('gemies', 'POST', '/v1/products', body, key);
    const m = await call('mention', 'POST', '/v1/products', body, key);
    expect([g.status, m.status]).toEqual([200, 200]);
    expect(m.json.id).not.toBe(g.json.id);
    expect([g.json.app, m.json.app]).toEqual(['gemies', 'mention']);
    // Within one scope the key replays as ever.
    const again = await call('gemies', 'POST', '/v1/products', body, key);
    expect(again.json.id).toBe(g.json.id);
    // And the merchant's own credential keeps its own namespace.
    const own = await call('oxy', 'POST', '/v1/products', body, key);
    expect([own.json.id, own.json.app]).not.toEqual([g.json.id, 'gemies']);
    expect(ids(await ok('oxy', 'GET', '/v1/products'))).toHaveLength(3);
  });

  describe('Orbit', () => {
    test('names the scope of a product or credit type on the Oxy merchant, and only there', async () => {
      const product = await orbit('POST', '/products', { name: 'Mention Plus', app: 'mention' });
      expect([product.status, product.json.app]).toEqual([200, 'mention']);
      expect(ids(await ok('mention', 'GET', '/v1/products'))).toEqual([product.json.id]);
      expect(ids(await ok('gemies', 'GET', '/v1/products'))).toEqual([]);

      const type = await orbit('POST', '/billing/credit_types', {
        lookup_key: 'gemies_credit',
        name: 'Gemies credits',
        app: 'gemies',
      });
      expect([type.status, type.json.app]).toEqual([200, 'gemies']);

      const own = await orbit('POST', '/products', { name: 'Oxy One' });
      expect(own.json.app).toBeNull();
      const badSlug = await orbit('POST', '/products', { name: 'X', app: 'Not A Slug' });
      expect(badSlug.status).toBe(400);
      // Scopes exist only on the Oxy merchant.
      const elsewhere = await orbit(
        'POST',
        '/products',
        { name: 'Mug', app: 'mention' },
        THIRD_PARTY_APP,
      );
      expect([elsewhere.status, elsewhere.json.error?.param]).toEqual([400, 'app']);
    });
  });
});
