/**
 * A customer IS an Oxy account (ADR 0027 D4) — over HTTP, against a real
 * database.
 *
 * What is pinned: `oxy_account` is written only when it is the account Oxy
 * verified the caller acts for (`serviceActingAs`, set by the service
 * middleware after Oxy's live check); one LIVE customer per account per
 * merchant, freed by a tombstone and independent across merchants; the
 * `?oxy_account=` list filter; that update cannot change it; and the one-time
 * backfill from oxy-api's `metadata.oxy_account_id`, which trusts first-party
 * merchants only, binds only the unambiguous rows, never prints an account
 * id, and is a no-op when run again.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import { must } from '../../__tests__/helpers/must';

const { createCustomersRouter } = await import('../customers');
const { gatewayDb, seedMerchant, useGatewayDatabase } = await import(
  '../../__tests__/helpers/gatewayTestDatabase'
);
const { insertCustomer } = await import('../../db/customers/customerRepository');
const { newId } = await import('../../lib/ids');
const { applyOxyAccountBackfill, describeBackfillPlan, planOxyAccountBackfill } = await import(
  '../../services/customers/oxyAccountBackfill'
);
const { customers, events } = await import('../../db/schema');
const { and, eq } = await import('drizzle-orm');
const { POSTGRES_TESTS_ENABLED } = await import('../../db/testDatabase');

const APP_ID = 'app_customers_oxy_account';
const OTHER_APP_ID = 'app_customers_oxy_account_other';

let credential = { appId: APP_ID };
/** The account Oxy verified this request acts for, or `undefined` for none. */
let actingFor: string | undefined;
/**
 * Who is calling: an own Oxy service (workload authority, `actsForPeople`,
 * oxy ADR 0066) or a third party with Console payment scopes and, when acting
 * for someone, that person's delegation grant. What the service middleware
 * sets after Oxy's live checks.
 */
let caller: 'first_party' | 'external' = 'first_party';

const stubRequireMerchant: RequestHandler = (req, _res, nextHandler) => {
  const authed = req as OxyAuthRequest;
  const base = {
    appId: credential.appId,
    appName: 't',
    credentialId: 'c',
    ownerAccountId: 'owner',
    environment: 'development' as const,
    tier: 'external' as const,
  };
  authed.serviceApp =
    caller === 'first_party'
      ? { ...base, authority: 'first_party' }
      : { ...base, scopes: ['payments:read', 'payments:write'] };
  if (actingFor !== undefined) {
    authed.serviceActingAs =
      caller === 'first_party'
        ? { userId: actingFor, authority: 'first_party' }
        : { userId: actingFor, authority: 'external', scopes: ['payments:read', 'payments:write'] };
  }
  nextHandler();
};

let server: Server;
let baseUrl = '';

// biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted field by field
type Json = any;

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Json };
}

describe.skipIf(!POSTGRES_TESTS_ENABLED)('customers.oxy_account (ADR 0027 D4)', () => {
  useGatewayDatabase();

  let merchantId = '';

  beforeAll(async () => {
    merchantId = (await seedMerchant({ oxyAppId: APP_ID, environment: 'development' })).id;
    await seedMerchant({ oxyAppId: OTHER_APP_ID, environment: 'development' });
    const app = express();
    app.use(express.json());
    app.use(createCustomersRouter({ requireMerchant: stubRequireMerchant }));
    app.use(
      (error: Error, _req: express.Request, res: express.Response, _n: express.NextFunction) => {
        res.status(500).json({ error: { type: 'api_error', message: error.message } });
      },
    );
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  beforeEach(() => {
    credential = { appId: APP_ID };
    actingFor = undefined;
    caller = 'first_party';
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('a customer created for the verified acting-for account carries it, and is listed by it', async () => {
    actingFor = 'oxy_acct_ada';
    const created = await call('POST', '/v1/customers', {
      email: 'ada@example.test',
      oxy_account: 'oxy_acct_ada',
    });
    expect(created.status).toBe(201);
    expect(created.body.oxy_account).toBe('oxy_acct_ada');

    actingFor = undefined;
    const plain = await call('POST', '/v1/customers', { email: 'guest@example.test' });
    expect(plain.status).toBe(201);
    expect(plain.body.oxy_account).toBeNull();

    const listed = await call('GET', '/v1/customers?oxy_account=oxy_acct_ada');
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((c: Json) => c.id)).toEqual([created.body.id]);
    const none = await call('GET', '/v1/customers?oxy_account=oxy_acct_nobody');
    expect(none.body.data).toEqual([]);

    const retrieved = await call('GET', `/v1/customers/${created.body.id}`);
    expect(retrieved.body.oxy_account).toBe('oxy_acct_ada');
  });

  test('oxy_account without a verified acting-for, or naming another account, is refused and writes nothing', async () => {
    const before = await gatewayDb()
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.merchantId, merchantId));

    const unverified = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_bob' });
    expect(unverified.status).toBe(403);
    expect(unverified.body.error).toMatchObject({
      type: 'permission_error',
      param: 'oxy_account',
    });

    actingFor = 'oxy_acct_carol';
    const other = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_bob' });
    expect(other.status).toBe(403);
    expect(other.body.error.param).toBe('oxy_account');

    const after = await gatewayDb()
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.merchantId, merchantId));
    expect(after.length).toBe(before.length);
  });

  test("a third party acting under the person's delegation grant binds the same way", async () => {
    caller = 'external';
    actingFor = 'oxy_acct_gus';
    const created = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_gus' });
    expect(created.status).toBe(201);
    expect(created.body.oxy_account).toBe('oxy_acct_gus');
    const other = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_hal' });
    expect(other.status).toBe(403);
  });

  test('acting for someone does not bind a customer that does not ask to be bound', async () => {
    actingFor = 'oxy_acct_dan';
    const created = await call('POST', '/v1/customers', { email: 'dan@example.test' });
    expect(created.status).toBe(201);
    expect(created.body.oxy_account).toBeNull();
  });

  test('one live customer per account per merchant; a tombstone frees it; other merchants are independent', async () => {
    actingFor = 'oxy_acct_eve';
    const first = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_eve' });
    expect(first.status).toBe(201);

    const second = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_eve' });
    expect(second.status).toBe(400);
    expect(second.body.error).toMatchObject({
      type: 'invalid_request_error',
      code: 'resource_already_exists',
      param: 'oxy_account',
    });

    credential = { appId: OTHER_APP_ID };
    const elsewhere = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_eve' });
    expect(elsewhere.status).toBe(201);

    credential = { appId: APP_ID };
    const deleted = await call('DELETE', `/v1/customers/${first.body.id}`);
    expect(deleted.status).toBe(200);
    const again = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_eve' });
    expect(again.status).toBe(201);
    const listed = await call('GET', '/v1/customers?oxy_account=oxy_acct_eve');
    expect(listed.body.data.map((c: Json) => c.id)).toEqual([again.body.id]);
  });

  test('update cannot set or change oxy_account', async () => {
    actingFor = 'oxy_acct_fay';
    const created = await call('POST', '/v1/customers', { oxy_account: 'oxy_acct_fay' });
    const changed = await call('POST', `/v1/customers/${created.body.id}`, {
      oxy_account: 'oxy_acct_other',
    });
    expect(changed.status).toBe(400);
    const retrieved = await call('GET', `/v1/customers/${created.body.id}`);
    expect(retrieved.body.oxy_account).toBe('oxy_acct_fay');
  });

  test('the database refuses an empty or oversized account id, whatever the writer', async () => {
    for (const value of ['', 'x'.repeat(129)]) {
      await expect(
        insertCustomer(gatewayDb(), {
          publicId: newId('cus'),
          merchantId,
          metadata: {},
          oxyAccountId: value,
        }),
      ).rejects.toThrow();
    }
  });

  test('the backfill binds only unambiguous first-party rows, reports the rest by cus_ id, and reruns as a no-op', async () => {
    const firstParty = await seedMerchant({ environment: 'development', firstParty: true });
    const thirdParty = await seedMerchant({ environment: 'development' });
    const seed = (merchant: string, metadata: Record<string, string>, oxyAccountId?: string) =>
      insertCustomer(gatewayDb(), {
        publicId: newId('cus'),
        merchantId: merchant,
        metadata,
        ...(oxyAccountId ? { oxyAccountId } : {}),
      });

    const clean = await seed(firstParty.id, { oxy_account_id: 'acct_clean' });
    const twinA = await seed(firstParty.id, { oxy_account_id: 'acct_twin' });
    const twinB = await seed(firstParty.id, { oxy_account_id: 'acct_twin' });
    await seed(firstParty.id, {}, 'acct_held');
    const held = await seed(firstParty.id, { oxy_account_id: 'acct_held' });
    const invalid = await seed(firstParty.id, { oxy_account_id: '' });
    const untrusted = await seed(thirdParty.id, { oxy_account_id: 'acct_third' });

    const plan = await planOxyAccountBackfill(gatewayDb());
    const mine = must(plan.merchants.find((m) => m.merchantPublicId === firstParty.publicId));
    expect(mine.bind.map((c) => c.customerPublicId)).toEqual([clean.publicId]);
    expect([...mine.ambiguous].sort()).toEqual([twinA.publicId, twinB.publicId].sort());
    expect(mine.alreadyHeld).toEqual([held.publicId]);
    expect(mine.invalid).toEqual([invalid.publicId]);
    expect(plan.merchants.some((m) => m.merchantPublicId === thirdParty.publicId)).toBe(false);
    // The plan only reads.
    const stillUnbound = await gatewayDb()
      .select({ oxy: customers.oxyAccountId })
      .from(customers)
      .where(eq(customers.id, clean.id));
    expect(stillUnbound[0]?.oxy).toBeNull();
    // What people read names no Oxy account.
    expect(JSON.stringify(describeBackfillPlan(plan))).not.toContain('acct_');

    const outcome = await applyOxyAccountBackfill(gatewayDb(), plan);
    expect(outcome.bound).toBeGreaterThanOrEqual(1);
    const bound = await gatewayDb()
      .select({ oxy: customers.oxyAccountId })
      .from(customers)
      .where(eq(customers.id, clean.id));
    expect(bound[0]?.oxy).toBe('acct_clean');
    const updates = await gatewayDb()
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.merchantId, firstParty.id), eq(events.type, 'customer.updated')));
    expect(updates.length).toBe(1);
    const third = await gatewayDb()
      .select({ oxy: customers.oxyAccountId })
      .from(customers)
      .where(eq(customers.id, untrusted.id));
    expect(third[0]?.oxy).toBeNull();

    const rerun = await planOxyAccountBackfill(gatewayDb());
    const after = rerun.merchants.find((m) => m.merchantPublicId === firstParty.publicId);
    expect(after?.bind ?? []).toEqual([]);
    // Applying the stale plan again binds nothing twice.
    const stale = await applyOxyAccountBackfill(gatewayDb(), plan);
    expect(stale.skipped).toContain(clean.publicId);
  });
});
