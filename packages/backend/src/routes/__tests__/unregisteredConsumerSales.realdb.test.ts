/**
 * ADR 0027 D9 at the hosted checkout, against the REAL Peable Tax service: a
 * merchant that lists where it does not sell to consumers unregistered
 * (`unregistered_consumer_sales.refuse_in`) refuses a payer placed there with
 * 400 `tax_registration_required` on the country field, before any payment
 * exists — with automatic tax on or off.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { eq } from 'drizzle-orm';
import express, { type RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import { uuidv7 } from '@oxy.so/db';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { paymentIntents } from '../../db/schema';
import { createFaircoinPayerLimit } from '../../lib/faircoinPayerLimit';
import { requestIdMiddleware } from '../../lib/requestId';
import { exclusiveTaxOf } from '../../__tests__/helpers/fakeTax';
import {
  gatewayDb,
  POSTGRES_TESTS_ENABLED,
  seedMerchant,
  seedPrice,
  useGatewayDatabase,
} from '../../__tests__/helpers/gatewayTestDatabase';
import type { TaxProvider } from '../../services/tax/provider';
import { createTaxService } from '../../services/tax/taxService';
import { createCheckoutSessionsRouter } from '../checkoutSessions';

// biome-ignore lint/suspicious/noExplicitAny: response bodies are read structurally by the assertions
type Json = Record<string, any>;

/** A provider that finds every sale standard-rated at 21%. */
const provider: TaxProvider = {
  id: 'fake_tax',
  livemode: false,
  async status() {
    return { active: true, headOffice: null, missing: [] };
  },
  async ensureHeadOffice() {},
  async syncRegistration() {
    return { providerRef: 'taxreg_provider' };
  },
  async calculate(input) {
    return {
      providerRef: 'taxcalc_provider',
      livemode: false,
      expiresAt: null,
      lineItems: input.lineItems.map((line) => {
        const amountTax = exclusiveTaxOf(line.amount, 21n);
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
              taxable_amount: line.amount.toString(),
              amount: amountTax.toString(),
              inclusive: false,
              taxability_reason: 'standard_rated',
            },
          ],
        };
      }),
    };
  },
};

let appId = '';
let merchant: MerchantRow;
let server: Server;
let baseUrl = '';
const tax = () => createTaxService({ db: gatewayDb(), providers: [provider] });

const stubRequireMerchant: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId,
    appName: 't',
    credentialId: 'c',
    ownerAccountId: 'owner',
    environment: 'development',
    tier: 'internal',
    authority: 'first_party',
  };
  next();
};
const passthrough: RequestHandler = (_req, _res, next) => next();

async function call(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Json }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

async function createSession(body: Json): Promise<Json> {
  const created = await call('POST', '/v1/checkout_sessions', {
    success_url: 'https://shop.example/thanks',
    ...body,
  });
  expect(created.status).toBe(201);
  return created.body;
}

/** The payer's request, from a connection the edge places in `ipCountry` (when given). */
async function payer(session: Json, suffix: string, body: unknown, ipCountry?: string) {
  const secret = decodeURIComponent(String(session.url).split('#cs=')[1] ?? '');
  return call('POST', `/v1/checkout_sessions/${session.id}/public${suffix}`, body, {
    'X-Peable-Client-Secret': secret,
    ...(ipCountry ? { 'CF-IPCountry': ipCountry, 'CF-Connecting-IP': '127.0.0.1' } : {}),
  });
}

/** A full billing address in `country`, as automatic tax needs it. */
const details = (country: string) => ({
  customer_details: {
    email: 'payer@example.test',
    name: 'Payer',
    address: { country, line1: '1 Main St', city: 'Capital', postal_code: '10001' },
  },
});

/** Approved tax settings refusing `refuseIn`, optionally with an OSS registration (in IE). */
async function settle(refuseIn: string[], options: { oss?: boolean } = {}) {
  const service = tax();
  await service.updateSettings(merchant, {
    legal_name: 'Seller Ltd',
    head_office: { country: 'US', state: 'DE' },
    unregistered_consumer_sales: { refuse_in: refuseIn },
  });
  if (options.oss)
    await service.createRegistration(merchant, { country: 'IE', scheme: 'eu_oss_union' });
  await service.approve(merchant, { userId: 'owner_1', officialApplication: true });
}

async function paymentsOf(): Promise<number> {
  const rows = await gatewayDb()
    .select({ id: paymentIntents.id })
    .from(paymentIntents)
    .where(eq(paymentIntents.merchantId, merchant.id));
  return rows.length;
}

function expectRefused(answer: { status: number; body: Json }) {
  expect(answer.status).toBe(400);
  expect(answer.body.error).toMatchObject({
    type: 'invalid_request_error',
    code: 'tax_registration_required',
    param: 'customer_details[address][country]',
  });
}

useGatewayDatabase();

beforeAll(() => {
  if (!POSTGRES_TESTS_ENABLED) return;
  const app = express();
  app.use(express.json());
  app.use(requestIdMiddleware);
  app.use(
    createCheckoutSessionsRouter({
      requireMerchant: stubRequireMerchant,
      sessionPayerLimit: passthrough,
      faircoinPayerLimit: createFaircoinPayerLimit(),
      checkout: { tax: tax() },
    }),
  );
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (!server) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  if (!POSTGRES_TESTS_ENABLED) return;
  appId = `app_${uuidv7()}`;
  merchant = await seedMerchant({ oxyAppId: appId, network: 'testnet' });
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('automatic tax on', () => {
  async function taxedSession(): Promise<Json> {
    const price = await seedPrice(merchant, { currency: 'EUR', unitAmount: '1000' });
    return createSession({
      line_items: [{ price: price.publicId, quantity: 1 }],
      automatic_tax: { enabled: true },
    });
  }

  test('an EU payer is refused at the country field when EU is listed and nothing covers them', async () => {
    await settle(['EU']);
    const session = await taxedSession();
    expectRefused(await payer(session, '', details('ES')));
    // The address was not taken and no payment exists.
    expect(await paymentsOf()).toBe(0);
    // Somewhere else the order is priced as any uncovered sale: zero tax.
    const elsewhere = await payer(session, '', details('CH'));
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.body.automatic_tax.status).toBe('complete');
    expect(elsewhere.body.total_details.amount_tax).toBe('0');
  });

  test('an OSS registration covers the EU: the same payer is priced with tax', async () => {
    await settle(['EU'], { oss: true });
    const session = await taxedSession();
    const priced = await payer(session, '', details('ES'));
    expect(priced.status).toBe(200);
    expect(priced.body.automatic_tax.status).toBe('complete');
    expect(priced.body.total_details.amount_tax).toBe('210');
  });

  test('an empty list refuses nowhere', async () => {
    await settle([]);
    const session = await taxedSession();
    const priced = await payer(session, '', details('ES'));
    expect(priced.status).toBe(200);
    expect(priced.body.total_details.amount_tax).toBe('0');
  });

  test('a country entry refuses that country and nothing else', async () => {
    await settle(['GB']);
    const session = await taxedSession();
    expectRefused(await payer(session, '', details('GB')));
    expect((await payer(session, '', details('ES'))).status).toBe(200);
  });

  test('the declared billing country places the payer, not where the connection is', async () => {
    await settle(['EU']);
    const session = await taxedSession();
    // No address yet: nothing is judged from the connection alone.
    const email = await payer(session, '', { customer_details: { email: 'p@example.test' } }, 'DE');
    expect(email.status).toBe(200);
    const us = details('US');
    const declared = await payer(
      session,
      '',
      {
        customer_details: {
          ...us.customer_details,
          address: { ...us.customer_details.address, state: 'NY' },
        },
      },
      'DE',
    );
    expect(declared.status).toBe(200);
    expect(declared.body.automatic_tax.status).toBe('complete');
    expectRefused(await payer(session, '', details('FR'), 'US'));
  });

  test('confirm judges it again, even on a price the payer already saw', async () => {
    await settle([]);
    const session = await taxedSession();
    expect((await payer(session, '', details('ES'))).body.automatic_tax.status).toBe('complete');
    // The owner then stops selling in the EU unregistered, and approves again.
    await settle(['EU']);
    expectRefused(await payer(session, '/confirm', {}));
    expect(await paymentsOf()).toBe(0);
  });
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)(
  'automatic tax off: it is still a "may we sell here" rule',
  () => {
    async function untaxedSession(
      extra: Json = {},
      product: { taxCode?: string } = {},
    ): Promise<Json> {
      const price = await seedPrice(merchant, {
        currency: 'FAIR',
        unitAmount: '250000000',
        ...product,
      });
      return createSession({ line_items: [{ price: price.publicId, quantity: 1 }], ...extra });
    }
    /** Settings never approved: a refusal holds as stored. */
    async function refuse(refuseIn: string[]) {
      await tax().updateSettings(merchant, {
        unregistered_consumer_sales: { refuse_in: refuseIn },
      });
    }
    const email = { customer_details: { email: 'p@example.test' } };

    test('without a billing address the connection places the payer; elsewhere it pays', async () => {
      await refuse(['EU']);
      const session = await untaxedSession();
      expectRefused(await payer(session, '', email, 'DE'));
      expect((await payer(session, '', email, 'US')).status).toBe(200);
      // The same order, confirmed from the EU: refused before any payment.
      expectRefused(await payer(session, '/confirm', {}, 'DE'));
      expect(await paymentsOf()).toBe(0);
      const confirmed = await payer(session, '/confirm', {}, 'US');
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.payment_intent).not.toBeNull();
    });

    test('a payer nothing places is refused (fail closed)', async () => {
      await refuse(['EU']);
      const session = await untaxedSession();
      expectRefused(await payer(session, '', email));
    });

    test('a collected billing address is the declared place', async () => {
      await refuse(['EU']);
      const session = await untaxedSession({ billing_address_collection: 'required' });
      const at = (country: string) => ({
        customer_details: { email: 'p@example.test', name: 'P', address: { country } },
      });
      expectRefused(await payer(session, '', at('FR'), 'US'));
      expect((await payer(session, '', at('US'), 'DE')).status).toBe(200);
    });

    test('a merchant with no list, or selling only nontaxable goods, is never refused', async () => {
      const plain = await untaxedSession();
      expect((await payer(plain, '', email, 'DE')).status).toBe(200);
      await refuse(['EU']);
      const free = await untaxedSession({}, { taxCode: 'txcd_00000000' });
      expect((await payer(free, '', email, 'DE')).status).toBe(200);
    });
  },
);
