/**
 * Catalog review over HTTP (ADR 0027 D11): on a merchant whose billing
 * settings require it, a price change is a proposal a SECOND person approves
 * in Orbit, and an API credential cannot make it. Through the real gateway and
 * Orbit's dashboard router against a real Postgres, with only Oxy stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type { RequestHandler } from 'express';
import { sql } from 'drizzle-orm';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import { isCheckViolation } from '@oxy.so/db';
import type { WebhookEventType } from '@peable.to/shared-types';
import { createGateway, type Gateway } from '../../server';
import { createDashboardRouter } from '../dashboard';
import { requestIdMiddleware } from '../../lib/requestId';
import { stubOxyAccess } from '../../__tests__/helpers/oxyAccessStub';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { must } from '../../__tests__/helpers/must';
import {
  gatewayDb,
  POSTGRES_TESTS_ENABLED,
  resetGatewayTables,
  seedMerchant,
  storedEvents,
  useGatewayDatabase,
} from '../../__tests__/helpers/gatewayTestDatabase';

type Json = Record<string, unknown>;

const APP_ID = 'app_catalog_review';
/** Two owners, one person who may only configure, and someone else. */
const ALICE = 'user_alice';
const BOB = 'user_bob';
const CAROL = 'user_carol_configure_only';
const OUTSIDER = 'user_outsider';

let gateway: Gateway | undefined;
let baseUrl = '';
let dashboardServer: Server | undefined;
let dashboardUrl = '';
let merchant: MerchantRow;

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId: APP_ID,
    appName: 'mention',
    scopes: ['payments:read', 'payments:write'],
    credentialId: 'c',
    ownerAccountId: 'owner',
    environment: 'development',
    tier: 'external',
  };
  next();
};

interface Answer {
  readonly status: number;
  readonly json: Json;
}

async function answerOf(response: Response): Promise<Answer> {
  return { status: response.status, json: (await response.json()) as Json };
}

/** The merchant API, as an app's service credential. */
async function api(method: string, path: string, body?: unknown): Promise<Answer> {
  return answerOf(
    await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

/** Orbit, as the signed-in `user`. */
async function orbit(user: string, method: string, path: string, body?: unknown): Promise<Answer> {
  const join = path.includes('?') ? '&' : '?';
  return answerOf(
    await fetch(
      `${dashboardUrl}/v1/dashboard/applications/${APP_ID}${path}${join}environment=development`,
      {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Test-User-Id': user },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    ),
  );
}

function expectStatus(answer: Answer, status: number, code?: string): Json {
  const error = answer.json.error as Json | undefined;
  expect([answer.status, error?.code]).toEqual([status, code]);
  return answer.json;
}

async function eventTypes(): Promise<WebhookEventType[]> {
  return (await storedEvents({ merchantId: merchant.id })).map(({ row }) => row.type);
}

async function proposalCount(): Promise<number> {
  const rows = await gatewayDb().execute<{ n: number }>(
    sql`select count(*)::int as n from catalog_change_proposals`,
  );
  return Number(must(rows[0]).n);
}

const data = (list: Json) => list.data as Json[];

useGatewayDatabase();

beforeAll(() => {
  gateway = createGateway({
    requireMerchant: stubRequireMerchant,
    optionalServiceAuth: (_req, _res, next) => next(),
  });
  gateway.httpServer.listen(0);
  baseUrl = `http://127.0.0.1:${(gateway.httpServer.address() as AddressInfo).port}`;

  const app = express();
  app.use(requestIdMiddleware);
  app.use(express.json());
  app.use(
    createDashboardRouter({
      requireOxyUser: (req, _res, next) => {
        const userId = req.header('X-Test-User-Id') ?? ALICE;
        (req as OxyAuthRequest).userId = userId;
        (req as OxyAuthRequest).accessToken = `token-for-${userId}`;
        next();
      },
      access: stubOxyAccess({
        application: (userId) => {
          if (userId === ALICE || userId === BOB) return { ownerAccountId: 'owner' };
          if (userId === CAROL) {
            return { ownerAccountId: 'owner', permissions: ['app:read', 'app:update'] };
          }
          return undefined;
        },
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

describe.skipIf(!POSTGRES_TESTS_ENABLED)('catalog review (ADR 0027 D11)', () => {
  let product: string;

  beforeEach(async () => {
    await resetGatewayTables();
    merchant = await seedMerchant({ oxyAppId: APP_ID, environment: 'development' });
    product = String(expectStatus(await api('POST', '/v1/products', { name: 'Plus' }), 200).id);
  });

  async function requireReview(): Promise<void> {
    // Turning review ON applies at once, from either surface.
    const settings = expectStatus(
      await api('POST', '/v1/billing_settings', { catalog_review: { required: true } }),
      200,
    );
    expect(settings.catalog_review).toEqual({ required: true });
  }

  const newPrice = (extra: Json = {}) => ({
    product,
    currency: 'EUR',
    unit_amount: '499',
    recurring: { interval: 'month' },
    ...extra,
  });

  test('a merchant that does not require review is unchanged: every write applies at once', async () => {
    const settings = expectStatus(await api('GET', '/v1/billing_settings'), 200);
    expect(settings.catalog_review).toEqual({ required: false });

    const fromApi = expectStatus(await api('POST', '/v1/prices', newPrice()), 200);
    expect(fromApi.object).toBe('price');
    const fromOrbit = expectStatus(await orbit(ALICE, 'POST', '/prices', newPrice()), 200);
    expect(fromOrbit.object).toBe('price');
    expectStatus(
      await api('POST', `/v1/prices/${String(fromApi.id)}`, { active: false, lookup_key: 'k' }),
      200,
    );
    expect(await proposalCount()).toBe(0);
    expect(await eventTypes()).toEqual([
      'product.created',
      'price.created',
      'price.created',
      'price.updated',
    ]);
  });

  test("a person's new price is a proposal; it applies only when a second person approves it", async () => {
    await requireReview();
    const proposed = expectStatus(
      await orbit(ALICE, 'POST', '/prices', newPrice({ lookup_key: 'plus_monthly', expand: [] })),
      202,
    );
    expect(proposed).toMatchObject({
      object: 'catalog_change_proposal',
      livemode: false,
      kind: 'create_price',
      target: product,
      status: 'pending',
      proposed_by: ALICE,
      decided_by: null,
      result: null,
      decided_at: null,
      // Frozen as asked, without `expand`.
      request: newPrice({ lookup_key: 'plus_monthly' }),
    });
    expect(String(proposed.id)).toMatch(/^ccp_[0-9a-f]{24}$/);
    expect(Number(proposed.expires_at) - Number(proposed.created)).toBe(14 * 24 * 60 * 60);
    // Nothing was sold yet.
    expect(data(expectStatus(await api('GET', `/v1/prices?product=${product}`), 200))).toEqual([]);

    const pending = expectStatus(
      await orbit(BOB, 'GET', '/catalog_change_proposals?status=pending'),
      200,
    );
    expect(data(pending).map((row) => row.id)).toEqual([proposed.id]);

    // The proposer cannot approve their own change.
    const path = `/catalog_change_proposals/${String(proposed.id)}`;
    expectStatus(
      await orbit(ALICE, 'POST', `${path}/approve`),
      403,
      'catalog_change_self_approval',
    );

    const approved = expectStatus(await orbit(BOB, 'POST', `${path}/approve`), 200);
    expect(approved).toMatchObject({ status: 'approved', proposed_by: ALICE, decided_by: BOB });
    const priceId = String(approved.result);
    expect(priceId).toMatch(/^price_/);
    const price = expectStatus(await api('GET', `/v1/prices/${priceId}`), 200);
    expect(price).toMatchObject({
      unit_amount: '499',
      currency: 'EUR',
      lookup_key: 'plus_monthly',
    });

    // Decided once.
    expectStatus(await orbit(BOB, 'POST', `${path}/approve`), 409, 'resource_conflict');
    expectStatus(await orbit(BOB, 'POST', `${path}/reject`), 409, 'resource_conflict');

    const events = await storedEvents({ merchantId: merchant.id });
    expect(events.map(({ row }) => row.type)).toEqual([
      'product.created',
      'catalog_change_proposal.created',
      'price.created',
      'catalog_change_proposal.approved',
    ]);
    // The applied change and its approval are one request, one transaction.
    const [, created, priceCreated, approval] = events.map(({ event }) => event);
    expect(must(priceCreated).request.id).toBe(must(approval).request.id);
    expect(must(created).request.id).not.toBe(must(approval).request.id);
    expect(must(approval).data.object).toMatchObject({ status: 'approved', result: priceId });
  });

  test("a price's credit_grant is frozen in its proposal and applies with it (ADR 0027 D6)", async () => {
    const creditType = expectStatus(
      await api('POST', '/v1/billing/credit_types', {
        lookup_key: 'mention_credit',
        name: 'Mention credits',
      }),
      200,
    );
    await requireReview();
    const grant = { credit_type: 'mention_credit', amount: '500', expires_after: null };
    // A credit type the merchant does not have is refused when proposed.
    expectStatus(
      await orbit(
        ALICE,
        'POST',
        '/prices',
        newPrice({ credit_grant: { ...grant, credit_type: 'nope' } }),
      ),
      400,
      'resource_missing',
    );
    const proposed = expectStatus(
      await orbit(ALICE, 'POST', '/prices', newPrice({ credit_grant: grant })),
      202,
    );
    expect(proposed.request).toEqual(newPrice({ credit_grant: grant }));
    const approved = expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(proposed.id)}/approve`),
      200,
    );
    const price = expectStatus(await api('GET', `/v1/prices/${String(approved.result)}`), 200);
    expect(price.credit_grant).toEqual({
      credit_type: creditType.id,
      amount: '500',
      category: 'paid',
      expires_after: null,
      priority: 50,
    });
  });

  test('the database refuses an approval by the proposer, whatever the code does', async () => {
    await requireReview();
    const proposed = expectStatus(await orbit(ALICE, 'POST', '/prices', newPrice()), 202);
    let raised: unknown;
    try {
      await gatewayDb().execute(
        sql`update catalog_change_proposals set status = 'approved', decided_by = proposed_by, decided_at = now() where public_id = ${String(proposed.id)}`,
      );
    } catch (error) {
      raised = error;
    }
    expect(isCheckViolation(raised, 'catalog_change_proposals_two_people_check')).toBe(true);
  });

  test('an API credential cannot change prices on a reviewed merchant, and proposes nothing', async () => {
    const price = expectStatus(await api('POST', '/v1/prices', newPrice()), 200);
    const priceId = String(price.id);
    const feature = expectStatus(
      await api('POST', '/v1/entitlements/features', { lookup_key: 'plus', name: 'Plus' }),
      200,
    );
    await requireReview();

    const refusals: [string, string, Json][] = [
      ['POST', '/v1/prices', newPrice()],
      ['POST', `/v1/prices/${priceId}`, { active: false }],
      ['POST', `/v1/prices/${priceId}`, { lookup_key: 'moved', transfer_lookup_key: true }],
      ['POST', `/v1/prices/${priceId}`, { tax_behavior: 'inclusive' }],
      ['POST', `/v1/products/${product}/features`, { entitlement_feature: String(feature.id) }],
      ['POST', `/v1/entitlements/features/${String(feature.id)}`, { active: false }],
      ['POST', '/v1/billing_settings', { catalog_review: { required: false } }],
      // What people can buy, and at what price (owner, 2026-12-19).
      ['POST', `/v1/products/${product}`, { active: false }],
      ['POST', `/v1/products/${product}`, { default_price: priceId }],
    ];
    for (const [method, path, body] of refusals) {
      const answer = await api(method, path, body);
      const error = expectStatus(answer, 403, 'catalog_review_required').error as Json;
      expect(error.type).toBe('permission_error');
    }
    // A product cannot bring its own price along either.
    const bundled = await api('POST', '/v1/products', {
      name: 'Bundle',
      default_price_data: { currency: 'EUR', unit_amount: '1' },
    });
    expect((expectStatus(bundled, 403, 'catalog_review_required').error as Json).param).toBe(
      'default_price_data',
    );

    // What review does not cover still applies at once.
    const renamed = expectStatus(
      await api('POST', `/v1/prices/${priceId}`, { nickname: 'Monthly', metadata: { a: 'b' } }),
      200,
    );
    expect(renamed).toMatchObject({ nickname: 'Monthly', active: true, lookup_key: null });
    // A no-op on a reviewed field moves nothing, so it is not a change to review.
    expectStatus(await api('POST', `/v1/prices/${priceId}`, { active: true }), 200);
    expectStatus(await api('POST', `/v1/products/${product}`, { name: 'Plus 2' }), 200);

    expect(await proposalCount()).toBe(0);
    expect(
      (await eventTypes()).filter((type) => type.startsWith('catalog_change_proposal')),
    ).toEqual([]);
  });

  test('a proposal is checked when it is made: a change that would be refused is refused now', async () => {
    const holder = expectStatus(
      await api('POST', '/v1/prices', newPrice({ lookup_key: 'plus_monthly' })),
      200,
    );
    expectStatus(
      await api('POST', `/v1/products/${product}`, { default_price: String(holder.id) }),
      200,
    );
    await requireReview();
    const taken = await orbit(ALICE, 'POST', '/prices', newPrice({ lookup_key: 'plus_monthly' }));
    expectStatus(taken, 400, 'lookup_key_taken');
    const archiveDefault = await orbit(ALICE, 'POST', `/prices/${String(holder.id)}`, {
      active: false,
    });
    expectStatus(archiveDefault, 400, 'price_is_default');
    expectStatus(
      await orbit(ALICE, 'POST', '/prices', newPrice({ product: 'prod_missing' })),
      400,
      'resource_missing',
    );
    expect(await proposalCount()).toBe(0);
    // The dry runs left no trace: no price, no event.
    expect(await eventTypes()).toEqual(['product.created', 'price.created', 'product.updated']);
  });

  test('a stale proposal never applies: approval refuses it once the catalog moved, and it expires', async () => {
    const current = expectStatus(
      await api('POST', '/v1/prices', newPrice({ lookup_key: 'plus_monthly' })),
      200,
    );
    const currentId = String(current.id);
    await requireReview();

    // A new amount takes over the lookup key (ADR 0027 D11's price change).
    const takeover = expectStatus(
      await orbit(
        ALICE,
        'POST',
        '/prices',
        newPrice({ unit_amount: '599', lookup_key: 'plus_monthly', transfer_lookup_key: true }),
      ),
      202,
    );
    // Two proposals against the same price.
    const archive = expectStatus(
      await orbit(ALICE, 'POST', `/prices/${currentId}`, { active: false }),
      202,
    );
    const rename = expectStatus(
      await orbit(BOB, 'POST', `/prices/${currentId}`, { lookup_key: 'plus_monthly_old' }),
      202,
    );

    // The first approved moves the price; the others were proposed against what it was.
    const takenOver = expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(takeover.id)}/approve`),
      200,
    );
    const moved = expectStatus(await api('GET', `/v1/prices/${currentId}`), 200);
    expect(moved.lookup_key).toBeNull();
    expect(
      expectStatus(await api('GET', `/v1/prices/${String(takenOver.result)}`), 200).lookup_key,
    ).toBe('plus_monthly');

    for (const [proposal, approver] of [
      [archive, BOB],
      [rename, ALICE],
    ] as const) {
      const path = `/catalog_change_proposals/${String(proposal.id)}`;
      expectStatus(await orbit(approver, 'POST', `${path}/approve`), 409, 'catalog_change_stale');
      // It expired, recorded; it can no longer be decided at all.
      expectStatus(await orbit(approver, 'POST', `${path}/approve`), 409, 'resource_conflict');
    }
    const listed = data(expectStatus(await orbit(BOB, 'GET', '/catalog_change_proposals'), 200));
    expect(listed.map((row) => [row.kind, row.status])).toEqual([
      ['update_price', 'expired'],
      ['update_price', 'expired'],
      ['create_price', 'approved'],
    ]);
    // The stale ones applied nothing.
    expect(expectStatus(await api('GET', `/v1/prices/${currentId}`), 200).active).toBe(true);

    // A product archived under a pending price makes it stale too (its basis moved).
    const later = expectStatus(await orbit(ALICE, 'POST', '/prices', newPrice()), 202);
    // Archiving the product is itself reviewed: proposed, then approved by the other person.
    const archived = expectStatus(
      await orbit(ALICE, 'POST', `/products/${product}`, { active: false }),
      202,
    );
    expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(archived.id)}/approve`),
      200,
    );
    expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(later.id)}/approve`),
      409,
      'catalog_change_stale',
    );

    expect(
      (await eventTypes()).filter((type) => type.startsWith('catalog_change_proposal')),
    ).toEqual([
      'catalog_change_proposal.created',
      'catalog_change_proposal.created',
      'catalog_change_proposal.created',
      'catalog_change_proposal.approved',
      'catalog_change_proposal.expired',
      'catalog_change_proposal.expired',
      'catalog_change_proposal.created',
      // The product's archive: proposed and approved.
      'catalog_change_proposal.created',
      'catalog_change_proposal.approved',
      'catalog_change_proposal.expired',
    ]);
  });

  test('a proposal is rejected, or expires when its time runs out', async () => {
    await requireReview();
    const withdrawn = expectStatus(await orbit(ALICE, 'POST', '/prices', newPrice()), 202);
    // The proposer may withdraw their own.
    const rejected = expectStatus(
      await orbit(ALICE, 'POST', `/catalog_change_proposals/${String(withdrawn.id)}/reject`),
      200,
    );
    expect(rejected).toMatchObject({ status: 'rejected', decided_by: ALICE, result: null });

    const listedLate = expectStatus(await orbit(ALICE, 'POST', '/prices', newPrice()), 202);
    const decidedLate = expectStatus(await orbit(ALICE, 'POST', '/prices', newPrice()), 202);
    await gatewayDb().execute(
      sql`update catalog_change_proposals set created_at = now() - interval '15 days', expires_at = now() - interval '1 day' where status = 'pending'`,
    );
    // A decision checks the clock itself…
    expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(decidedLate.id)}/approve`),
      409,
      'catalog_change_stale',
    );
    // …and a list expires what ran out before it shows anything as pending.
    const pending = expectStatus(
      await orbit(BOB, 'GET', '/catalog_change_proposals?status=pending'),
      200,
    );
    expect(data(pending)).toEqual([]);
    const all = data(expectStatus(await orbit(BOB, 'GET', '/catalog_change_proposals'), 200));
    expect(all.map((row) => [row.id, row.status, row.decided_by])).toEqual([
      [decidedLate.id, 'expired', null],
      [listedLate.id, 'expired', null],
      [withdrawn.id, 'rejected', ALICE],
    ]);
    expect(data(expectStatus(await api('GET', `/v1/prices?product=${product}`), 200))).toEqual([]);
    expect(
      (await eventTypes()).filter((type) => type.startsWith('catalog_change_proposal')),
    ).toEqual([
      'catalog_change_proposal.created',
      'catalog_change_proposal.rejected',
      'catalog_change_proposal.created',
      'catalog_change_proposal.created',
      'catalog_change_proposal.expired',
      'catalog_change_proposal.expired',
    ]);
  });

  test("a product's active and default_price are approved by a second person too", async () => {
    const price = expectStatus(await api('POST', '/v1/prices', newPrice()), 200);
    const priceId = String(price.id);
    await requireReview();
    const archive = expectStatus(
      await orbit(ALICE, 'POST', `/products/${product}`, { active: false, name: 'Plus 3' }),
      202,
    );
    expect(archive).toMatchObject({ kind: 'update_product', target: product, status: 'pending' });
    const makeDefault = expectStatus(
      await orbit(ALICE, 'POST', `/products/${product}`, { default_price: priceId }),
      202,
    );
    // Nothing moved yet: the product is sold as before and keeps its name.
    expect(expectStatus(await api('GET', `/v1/products/${product}`), 200)).toMatchObject({
      active: true,
      name: 'Plus',
      default_price: null,
    });
    // A change review does not cover applies at once.
    expect(
      expectStatus(
        await orbit(ALICE, 'POST', `/products/${product}`, { description: 'Monthly' }),
        200,
      ),
    ).toMatchObject({ description: 'Monthly' });

    expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(makeDefault.id)}/approve`),
      200,
    );
    expect(expectStatus(await api('GET', `/v1/products/${product}`), 200).default_price).toBe(
      priceId,
    );
    // The archive was proposed before the default moved: it is stale now, and never applies.
    expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(archive.id)}/approve`),
      409,
      'catalog_change_stale',
    );
    expect(expectStatus(await api('GET', `/v1/products/${product}`), 200).active).toBe(true);
  });

  test('what a product grants, and turning review off, are approved by a second person too', async () => {
    const feature = String(
      expectStatus(
        await api('POST', '/v1/entitlements/features', { lookup_key: 'plus', name: 'Plus' }),
        200,
      ).id,
    );
    await requireReview();

    const attach = expectStatus(
      await orbit(ALICE, 'POST', `/products/${product}/features`, {
        entitlement_feature: feature,
      }),
      202,
    );
    expect(attach).toMatchObject({ kind: 'attach_feature', target: product });
    const grants = () => api('GET', `/v1/products/${product}/features`);
    expect(data(expectStatus(await grants(), 200))).toEqual([]);
    const attached = expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(attach.id)}/approve`),
      200,
    );
    const attachment = String(attached.result);
    expect(data(expectStatus(await grants(), 200)).map((row) => row.id)).toEqual([attachment]);

    const detach = expectStatus(
      await orbit(BOB, 'DELETE', `/products/${product}/features/${attachment}`),
      202,
    );
    expect(detach).toMatchObject({
      kind: 'detach_feature',
      request: { product_feature: attachment },
    });
    const archive = expectStatus(
      await orbit(BOB, 'POST', `/entitlements/features/${feature}`, { active: false }),
      202,
    );
    expectStatus(
      await orbit(ALICE, 'POST', `/catalog_change_proposals/${String(detach.id)}/approve`),
      200,
    );
    expect(data(expectStatus(await grants(), 200))).toEqual([]);
    expectStatus(
      await orbit(ALICE, 'POST', `/catalog_change_proposals/${String(archive.id)}/approve`),
      200,
    );
    // A feature's name is not reviewed.
    expectStatus(
      await orbit(BOB, 'POST', `/entitlements/features/${feature}`, { name: 'Plus 2' }),
      200,
    );

    // Turning review off is itself a reviewed change.
    const off = expectStatus(
      await orbit(ALICE, 'POST', '/billing_settings', { catalog_review: { required: false } }),
      202,
    );
    expect(off).toMatchObject({ kind: 'update_billing_settings', target: null });
    const still = expectStatus(await orbit(ALICE, 'GET', '/billing_settings'), 200);
    expect(still.catalog_review).toEqual({ required: true });
    expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(off.id)}/approve`),
      200,
    );
    const settings = expectStatus(await orbit(ALICE, 'GET', '/billing_settings'), 200);
    expect(settings.catalog_review).toEqual({ required: false });
    // And from then on, writes apply at once again.
    expectStatus(await api('POST', '/v1/prices', newPrice()), 200);
  });

  test('a proposed attachment carries its value and duration, frozen, and is refused at once when it would be', async () => {
    const seats = String(
      expectStatus(
        await api('POST', '/v1/entitlements/features', {
          lookup_key: 'seats',
          name: 'Seats',
          value_type: 'quantity',
          combination: 'sum',
        }),
        200,
      ).id,
    );
    await requireReview();
    // The dry run refuses what the apply would: a quantity feature needs its value.
    expectStatus(
      await orbit(ALICE, 'POST', `/products/${product}/features`, { entitlement_feature: seats }),
      400,
      'parameter_missing',
    );
    const proposed = expectStatus(
      await orbit(ALICE, 'POST', `/products/${product}/features`, {
        entitlement_feature: seats,
        value: '5',
        duration: { interval: 'day', interval_count: 30 },
      }),
      202,
    );
    expect(proposed).toMatchObject({
      kind: 'attach_feature',
      request: {
        entitlement_feature: seats,
        value: '5',
        duration: { interval: 'day', interval_count: 30 },
      },
    });
    const approved = expectStatus(
      await orbit(BOB, 'POST', `/catalog_change_proposals/${String(proposed.id)}/approve`),
      200,
    );
    const [attachment] = data(
      expectStatus(await api('GET', `/v1/products/${product}/features`), 200),
    );
    expect(attachment).toMatchObject({
      id: approved.result,
      value: '5',
      duration: { interval: 'day', interval_count: 30 },
    });
  });

  test('deciding needs billing:manage; proposing needs what the write needs', async () => {
    await requireReview();
    // Carol may configure the catalog, so she proposes a price…
    const proposed = expectStatus(await orbit(CAROL, 'POST', '/prices', newPrice()), 202);
    expect(proposed.proposed_by).toBe(CAROL);
    const path = `/catalog_change_proposals/${String(proposed.id)}`;
    // …but she cannot decide one: that is an owner's or admin's (`money`).
    const refused = expectStatus(
      await orbit(CAROL, 'POST', `${path}/approve`),
      403,
      'permission_required',
    );
    expect((refused.error as Json).param).toBe('billing:manage');
    expectStatus(await orbit(CAROL, 'POST', `${path}/reject`), 403, 'permission_required');
    // She may read them.
    expectStatus(await orbit(CAROL, 'GET', '/catalog_change_proposals'), 200);
    // Someone else entirely may do none of it.
    expectStatus(
      await orbit(OUTSIDER, 'GET', '/catalog_change_proposals'),
      403,
      'application_membership_required',
    );
    expectStatus(
      await orbit(OUTSIDER, 'POST', `${path}/approve`),
      403,
      'application_membership_required',
    );
    expectStatus(await orbit(ALICE, 'POST', `${path}/approve`), 200);
    expectStatus(
      await orbit(ALICE, 'POST', '/catalog_change_proposals/ccp_missing/approve'),
      404,
      'resource_missing',
    );
  });
});
