/**
 * Orbit's money model (ADR 0015), end to end over HTTP and through the event
 * drain, against a real database and one recording fake provider per mode.
 *
 * What is pinned:
 *  - a merchant opens its OWN account; its card payments become destination
 *    charges with `on_behalf_of` and the fee its schedule computes; an Oxy
 *    first-party merchant stays a platform charge with no fee; a marketplace
 *    with no own account stays a platform charge; a platform names
 *    `transfer_data` for its seller;
 *  - the fee the provider took becomes a `fee_…`, and its refund an `fr_…`;
 *  - the ledger: every journal sums to zero, ingestion is idempotent, a
 *    release moves pending to available, the balance reads from the entries;
 *  - payouts mirrored from events, instructed on a manual schedule, and their
 *    reconciliation report;
 *  - the daily reconciliation records a mismatch and never corrects it;
 *  - `Peable-Account` scoping, the third-party live gate, FairCoin entries.
 */
import { testAcceptance } from '../../__tests__/termsAcceptanceFixture';
import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest, OxyServiceEnvironment } from '@oxy.so/core/server';
import { sql } from 'drizzle-orm';
import type {
  ProviderAccountSnapshot,
  ProviderApplicationFee,
  ProviderBalanceTransaction,
  ProviderMode,
  ProviderPayout,
  ProviderSettlement,
} from '../../services/providers/provider';

/** Every provider call, `<mode>:<fn>`, and the request it carried. */
const calls: { readonly name: string; readonly request: unknown }[] = [];
let counter = 0;
const next = () => String(++counter);

/** What the fake provider holds, per provider account (`null` is the platform). */
const accountState = new Map<
  string,
  {
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    interval: 'manual' | 'daily';
    /** Overrides of what the provider reports, for the direct-charge readiness matrix. */
    directCharges?: boolean;
    cardPayments?: 'active' | 'pending' | 'inactive' | null;
    transfers?: 'active' | 'pending' | 'inactive';
  }
>();
const providerTxns = new Map<string | null, ProviderBalanceTransaction[]>();
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
const providerPayouts = new Map<string, Mutable<ProviderPayout> & { account: string }>();
const providerFees = new Map<
  string,
  Omit<ProviderApplicationFee, 'refunds'> & { refunds: ProviderApplicationFee['refunds'][number][] }
>();
const chargeTxns = new Map<string, ProviderBalanceTransaction[]>();

function snapshotOf(id: string): ProviderAccountSnapshot {
  const state = accountState.get(id) ?? {
    chargesEnabled: false,
    payoutsEnabled: false,
    interval: 'daily' as const,
  };
  return {
    providerAccountId: id,
    directChargesConfigured: state.directCharges ?? true,
    payoutsEnabled: state.payoutsEnabled,
    chargesEnabled: state.chargesEnabled,
    transfersCapability: state.transfers ?? (state.chargesEnabled ? 'active' : 'pending'),
    cardPaymentsCapability:
      state.cardPayments === undefined
        ? state.chargesEnabled
          ? 'active'
          : 'pending'
        : state.cardPayments,
    currentlyDue: state.chargesEnabled ? [] : ['business_profile.url'],
    eventuallyDue: [],
    pastDue: [],
    pendingVerification: [],
    defaultCurrency: 'EUR',
    businessProfile: {
      name: 'Shop',
      url: null,
      support_email: null,
      support_url: null,
      product_description: null,
      mcc: null,
    },
    settings: {
      payouts: {
        schedule: {
          interval: state.interval,
          delay_days: 2,
          weekly_anchor: null,
          monthly_anchor: null,
        },
        statement_descriptor: null,
      },
      payments: { statement_descriptor: 'SHOP' },
      branding: { primary_color: null, secondary_color: null },
    },
  };
}

export function txn(
  id: string,
  overrides: Partial<ProviderBalanceTransaction> = {},
): ProviderBalanceTransaction {
  return {
    providerObjectId: id,
    amount: '10000',
    fee: '320',
    net: '9680',
    currency: 'EUR',
    type: 'payment',
    reportingCategory: 'charge',
    status: 'pending',
    availableOn: new Date('2026-11-10T00:00:00Z'),
    created: new Date(),
    description: null,
    exchangeRate: null,
    feeDetails: [{ amount: '320', currency: 'EUR', type: 'application_fee' }],
    sourceObjectId: null,
    sourceKind: null,
    originatingChargeObjectId: null,
    ...overrides,
  };
}

function fakeProviderFor(mode: ProviderMode) {
  const record = (fn: string, request: unknown = null) =>
    calls.push({ name: `${mode}:${fn}`, request });
  return {
    id: 'stripe' as const,
    createPayment: async (request: unknown) => {
      record('createPayment', request);
      return {
        providerObjectId: `pi_${mode}_${next()}`,
        status: 'requires_payment_method' as const,
        clientAction: { kind: 'client_secret' as const, value: `secret_${mode}` },
      };
    },
    confirm: async () => {
      throw new Error('not used');
    },
    capture: async () => {
      throw new Error('not used');
    },
    cancel: async () => {
      throw new Error('not used');
    },
    refund: async (request: unknown) => {
      record('refund', request);
      return { providerObjectId: `re_${mode}_${next()}`, state: 'pending' as const };
    },
    getStatus: async (id: string) => ({
      providerObjectId: id,
      status: 'requires_payment_method' as const,
    }),
    verifyEvent: async () => {
      throw new Error('not used');
    },
    createTransfer: async () => {
      throw new Error('not used');
    },
    reverseTransfer: async () => {
      throw new Error('not used');
    },
    createAccount: async (request: { role: string }) => {
      record('createAccount', request);
      const id = `acct_${mode}_${next()}`;
      accountState.set(id, { chargesEnabled: false, payoutsEnabled: false, interval: 'daily' });
      return snapshotOf(id);
    },
    accountSession: async (request: unknown) => {
      record('accountSession', request);
      return {
        clientSecret: `session_${next()}`,
        publishableKey: `pk_${mode}_fake`,
        expiresAt: new Date(Date.now() + 300_000),
      };
    },
    accountLink: async (request: unknown) => {
      record('accountLink', request);
      return { url: 'https://connect.example/onboard', expiresAt: new Date(Date.now() + 300_000) };
    },
    getAccount: async (id: string) => {
      record('getAccount', id);
      return snapshotOf(id);
    },
    updateAccount: async (
      id: string,
      update: { payoutSchedule?: { interval: 'manual' | 'daily' } },
    ) => {
      record('updateAccount', update);
      const state = accountState.get(id);
      if (state && update.payoutSchedule) state.interval = update.payoutSchedule.interval;
      return snapshotOf(id);
    },
    listBalanceTransactions: async (request: { account: string | null; payout?: string }) => {
      record('listBalanceTransactions', request);
      const all = providerTxns.get(request.account) ?? [];
      const data =
        request.payout === undefined
          ? all
          : all.filter((entry) => payoutOfTxn.get(entry.providerObjectId) === request.payout);
      return { data: [...data], hasMore: false };
    },
    getChargeBalanceTransactions: async (chargeId: string) => {
      record('getChargeBalanceTransactions', chargeId);
      return chargeTxns.get(chargeId) ?? [];
    },
    getPayout: async (account: string, id: string) => {
      record('getPayout', { account, id });
      const payout = providerPayouts.get(id);
      if (!payout || payout.account !== account) throw new Error(`no payout ${id}`);
      return payout;
    },
    listPayouts: async (request: { account: string }) => {
      record('listPayouts', request);
      return {
        data: [...providerPayouts.values()].filter((p) => p.account === request.account),
        hasMore: false,
      };
    },
    createPayout: async (request: { account: string; amount: string; currency: string }) => {
      record('createPayout', request);
      const payout = {
        providerObjectId: `po_${mode}_${next()}`,
        amount: request.amount,
        currency: request.currency,
        status: 'pending' as const,
        method: 'standard' as const,
        type: 'bank_account' as const,
        automatic: false,
        arrivalDate: new Date('2026-11-12T00:00:00Z'),
        description: null,
        statementDescriptor: null,
        failureCode: null,
        created: new Date(),
        account: request.account,
      };
      providerPayouts.set(payout.providerObjectId, payout);
      return payout;
    },
    cancelPayout: async (request: { account: string; providerObjectId: string }) => {
      record('cancelPayout', request);
      const payout = providerPayouts.get(request.providerObjectId);
      if (!payout) throw new Error('no payout');
      payout.status = 'canceled';
      return payout;
    },
    getApplicationFee: async (id: string) => {
      record('getApplicationFee', id);
      const fee = providerFees.get(id);
      if (!fee) throw new Error(`no fee ${id}`);
      return fee;
    },
    cancelRefund: async (request: { providerObjectId: string }) => {
      record('cancelRefund', request);
      return { providerObjectId: request.providerObjectId, state: 'canceled' as const };
    },
    // Settlement reads and dispute answers: what a seller's direct charge
    // reaches on ITS account (the registry mock records the account scope).
    getSettlement: async (chargeId: string) => {
      record('getSettlement', chargeId);
      return settlementFigures('10000', '320');
    },
    getRefundSettlement: async (refundId: string) => {
      record('getRefundSettlement', refundId);
      return settlementFigures('5000', '0', -1n);
    },
    getDisputeSettlement: async (disputeId: string) => {
      record('getDisputeSettlement', disputeId);
      return settlementFigures('10000', '1500', -1n);
    },
    getDispute: async (id: string) => {
      record('getDispute', id);
      return disputeSnapshot(id, 'needs_response');
    },
    updateDisputeEvidence: async () => {
      throw new Error('not used');
    },
    uploadDisputeEvidenceFile: async () => {
      throw new Error('not used');
    },
    closeDispute: async (request: { providerObjectId: string }) => {
      record('closeDispute', request);
      return disputeSnapshot(request.providerObjectId, 'lost');
    },
  };
}

/** A settlement as the provider reports it: `gross` a magnitude, `net` signed. */
function settlementFigures(gross: string, fee: string, sign: 1n | -1n = 1n): ProviderSettlement {
  return {
    status: 'available',
    gross,
    fee,
    net: String(sign * (BigInt(gross) - sign * BigInt(fee))),
    currency: 'EUR',
    availableOn: new Date('2026-11-10T00:00:00Z'),
    exchangeRate: null,
  };
}

function disputeSnapshot(_id: string, status: 'needs_response' | 'lost') {
  return {
    status,
    hasEvidence: false,
    submissionCount: 0,
    isChargeRefundable: false,
    evidence: {} as never,
  };
}

/** Which provider payout a provider transaction was paid out by. */
const payoutOfTxn = new Map<string, string>();

const fakes = { test: fakeProviderFor('test'), live: fakeProviderFor('live') };
const realRegistry = await import('../../services/providers/registry');
// Captured BEFORE the mock: `mock.module` rewrites the namespace in place, so a
// call through `realRegistry.x` afterwards would recurse into the mock.
const {
  resolveProvider: realResolveProvider,
  resolveCardProvider: realResolveCardProvider,
  availableProviderModes: realAvailableProviderModes,
} = realRegistry;
let useFakeRegistry = false;
const { config } = await import('../../config');
const fakeFor = (mode: ProviderMode) => (config.stripe[mode]?.cardRail ? fakes[mode] : undefined);
mock.module('../../services/providers/registry', () => ({
  ...realRegistry,
  resolveProvider: (id: 'stripe', mode: ProviderMode, account?: string | null) => {
    if (!useFakeRegistry) return realResolveProvider(id, mode, account);
    if (account) calls.push({ name: `${mode}:account_scope`, request: account });
    return fakeFor(mode);
  },
  resolveCardProvider: (mode: ProviderMode) =>
    useFakeRegistry ? fakeFor(mode) : realResolveCardProvider(mode),
  availableProviderModes: (id: 'stripe') =>
    useFakeRegistry ? ['test', 'live'] : realAvailableProviderModes(id),
}));

const { setStripeModes, stripeModeFixture } = await import('../../__tests__/helpers/stripeModes');
const { createPaymentIntentsRouter } = await import('../paymentIntents');
const { createCheckoutSessionsRouter } = await import('../checkoutSessions');
const { createRefundsRouter } = await import('../refunds');
const { createDisputesRouter } = await import('../disputes');
const { createConnectedAccountsRouter } = await import('../connectedAccounts');
const { createMoneyRouter, refuseMisplacedPeableAccount } = await import('../money');
const { gatewayDb, seedIntent, seedMerchant, storedEvents, useGatewayDatabase } = await import(
  '../../__tests__/helpers/gatewayTestDatabase'
);
const { must } = await import('../../__tests__/helpers/must');
const { POSTGRES_TESTS_ENABLED } = await import('../../db/testDatabase');
const { findMerchantAccount, findAccountByPublicId } = await import(
  '../../db/accounts/connectedAccountRepository'
);
const { findIntentByPublicId, linkProviderCharge, linkProviderObject, updateIntentState } =
  await import('../../db/payments/paymentIntentRepository');
const { insertProviderEvent, findProviderEventById } = await import(
  '../../db/providers/providerEventRepository'
);
const { processProviderEvent } = await import('../../services/providers/eventProcessor');
const { syncAccountLedger } = await import('../../services/money/ledger');
const { reconcileAccount } = await import('../../services/money/reconciliation');
const { transitionIntent } = await import('../../services/intentTransition');
const { refreshConnectedAccount } = await import('../../services/accounts/connectedAccountService');

/** The credential the next request carries. */
const credential: {
  appId: string;
  environment: OxyServiceEnvironment;
  firstParty: boolean;
} = { appId: 'app_money', environment: 'development', firstParty: false };

const stubRequireMerchant: RequestHandler = (req, _res, nextHandler) => {
  (req as OxyAuthRequest).serviceApp = credential.firstParty
    ? {
        appId: credential.appId,
        appName: 't',
        credentialId: 'c',
        ownerAccountId: 'owner',
        environment: credential.environment,
        tier: 'internal',
        authority: 'first_party',
      }
    : {
        appId: credential.appId,
        appName: 't',
        scopes: ['payments:read', 'payments:write'],
        credentialId: 'c',
        ownerAccountId: 'owner',
        environment: credential.environment,
        tier: 'external',
      };
  nextHandler();
};
const passthrough: RequestHandler = (_req, _res, nextHandler) => nextHandler();

let server: Server;
let baseUrl = '';
let restoreModes: () => void = () => undefined;

type Json = Record<string, unknown> & {
  error?: { type: string; code?: string; message: string; param?: string };
};

async function call(
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Json }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, json: (await response.json()) as Json };
}

function as(appId: string, environment: OxyServiceEnvironment = 'development', firstParty = false) {
  credential.appId = appId;
  credential.environment = environment;
  credential.firstParty = firstParty;
}

/** A merchant with its own onboarded account (charges and payouts enabled). */
async function onboardedMerchant(
  appId: string,
  environment: OxyServiceEnvironment = 'development',
) {
  as(appId, environment);
  const merchant = await seedMerchant({ oxyAppId: appId, environment });
  const opened = await call('POST', '/v1/account', {
    country: 'es',
    business_type: 'company',
    tos_acceptance: testAcceptance(),
  });
  expect(opened.status).toBe(201);
  const account = must(await findMerchantAccount(gatewayDb(), merchant.id));
  accountState.set(must(account.providerAccountId), {
    chargesEnabled: true,
    payoutsEnabled: true,
    interval: 'daily',
  });
  const refreshed = await refreshConnectedAccount(account);
  return { merchant, account: refreshed, providerAccountId: must(account.providerAccountId) };
}

async function storeEvent(
  type: string,
  objectIds: Record<string, string>,
  providerAccountId: string | null = null,
  payload: Record<string, unknown> = {},
) {
  const eventId = `evt_money_${next()}`;
  const id = await insertProviderEvent(gatewayDb(), {
    provider: 'stripe',
    providerEventId: eventId,
    providerAccountId,
    type,
    livemode: false,
    apiVersion: '2026-07-29.dahlia',
    objectIds,
    payload: { id: eventId, object: 'event', ...payload },
  });
  return must(id ? await findProviderEventById(gatewayDb(), id) : null);
}

async function journalSums(): Promise<string[]> {
  const rows = await gatewayDb().execute(
    sql`select sum(amount::numeric)::text as total from ledger_entries group by journal_id having sum(amount::numeric) <> 0`,
  );
  return rows.map((row) => String(row.total));
}

describe.skipIf(!POSTGRES_TESTS_ENABLED)("Orbit's money model (ADR 0015)", () => {
  useGatewayDatabase();

  beforeAll(() => {
    useFakeRegistry = true;
    restoreModes = setStripeModes({
      test: stripeModeFixture('test'),
      live: stripeModeFixture('live'),
    });
    const app = express();
    app.use(express.json());
    app.use(refuseMisplacedPeableAccount);
    app.use(
      createPaymentIntentsRouter({
        requireMerchant: stubRequireMerchant,
        optionalServiceAuth: passthrough,
      }),
    );
    app.use(createRefundsRouter({ requireMerchant: stubRequireMerchant }));
    app.use(createDisputesRouter({ requireMerchant: stubRequireMerchant }));
    app.use(createConnectedAccountsRouter({ requireMerchant: stubRequireMerchant }));
    app.use(createMoneyRouter({ requireMerchant: stubRequireMerchant }));
    app.use(
      createCheckoutSessionsRouter({
        requireMerchant: stubRequireMerchant,
        sessionPayerLimit: passthrough,
      }),
    );
    app.use(
      (error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(500).json({ error: { type: 'api_error', message: error.message } });
      },
    );
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  beforeEach(() => {
    calls.length = 0;
    config.orbit.thirdPartyLivePayments = false;
  });

  afterAll(async () => {
    restoreModes();
    useFakeRegistry = false;
    config.orbit.thirdPartyLivePayments = false;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  describe('the merchant account', () => {
    test('a merchant without one is told so, never shown zeros', async () => {
      as('app_no_account');
      await seedMerchant({ oxyAppId: 'app_no_account' });
      const account = await call('GET', '/v1/account');
      expect(account.status).toBe(404);
      expect(account.json.error?.code).toBe('account_missing');
      const balance = await call('GET', '/v1/balance');
      expect(balance.status).toBe(404);
      expect(balance.json.error?.code).toBe('account_missing');
    });

    test('a third-party merchant without an account is also told it has no payouts account', async () => {
      as('app_no_payouts_account');
      await seedMerchant({ oxyAppId: 'app_no_payouts_account' });
      const payouts = await call('GET', '/v1/payouts');
      expect(payouts.status).toBe(404);
      expect(payouts.json.error?.code).toBe('account_missing');
    });

    test('a first-party merchant has nothing to open: no payouts, never account_missing', async () => {
      as('app_fp_no_account', 'development', true);
      await seedMerchant({ oxyAppId: 'app_fp_no_account', firstParty: true });
      const payouts = await call('GET', '/v1/payouts');
      expect(payouts.status).toBe(200);
      expect(payouts.json.data).toEqual([]);
      expect(payouts.json.has_more).toBe(false);
      const balance = await call('GET', '/v1/balance');
      expect(balance.status).toBe(200);
      expect(balance.json.account).toBeNull();
      // Its own account still reads as absent: the platform ledger is not an account.
      const account = await call('GET', '/v1/account');
      expect(account.status).toBe(404);
    });

    test('opens with no provider dashboard, reads back Stripe-shaped, and writes settings', async () => {
      as('app_open');
      await seedMerchant({ oxyAppId: 'app_open' });
      const opened = await call('POST', '/v1/account', {
        country: 'es',
        business_type: 'company',
        tos_acceptance: testAcceptance(),
      });
      expect(opened.status).toBe(201);
      expect(opened.json.object).toBe('account');
      expect(opened.json.type).toBe('merchant');
      expect(opened.json.country).toBe('ES');
      expect(opened.json.charges_enabled).toBe(false);
      expect(opened.json.requirements).toEqual({
        currently_due: ['business_profile.url'],
        eventually_due: [],
        past_due: [],
        pending_verification: [],
        disabled_reason: null,
      });
      expect(JSON.stringify(opened.json)).not.toContain('acct_');
      expect(calls.find((c) => c.name === 'test:createAccount')?.request).toMatchObject({
        role: 'merchant',
      });

      // A second open converges.
      const again = await call('POST', '/v1/account', {
        country: 'es',
        business_type: 'company',
        tos_acceptance: testAcceptance(),
      });
      expect(again.status).toBe(400);
      expect(again.json.error?.param).toBe('country');

      const updated = await call('POST', '/v1/account', {
        settings: { payouts: { schedule: { interval: 'manual' } } },
      });
      expect(updated.status).toBe(200);
      expect(
        (updated.json.settings as { payouts: { schedule: { interval: string } } }).payouts.schedule
          .interval,
      ).toBe('manual');
      const link = await call('POST', '/v1/account_links', {
        refresh_url: 'https://orbit.peable.to/account?refresh=1',
        return_url: 'https://orbit.peable.to/account',
      });
      expect(link.status).toBe(201);
      expect(link.json.object).toBe('account_link');
    });
  });

  describe('embedded Connect sessions', () => {
    test('requires affirmative acceptance before opening a seller and scopes each session to it', async () => {
      as('app_embedded_platform');
      const platform = await seedMerchant({ oxyAppId: 'app_embedded_platform' });
      await seedMerchant({ oxyAppId: 'app_embedded_other' });
      const seller = {
        external_ref: 'store_embedded',
        country: 'ES',
        business_type: 'company',
        email: 'owner@example.test',
        business_profile: { name: 'Owner Store' },
      };
      const refused = await call('POST', '/v1/connected_accounts', seller);
      expect(refused.status).toBe(409);

      const stale = await call('POST', '/v1/connected_accounts', {
        ...seller,
        tos_acceptance: { ...testAcceptance(), terms_version: '2026-12-02' },
      });
      expect(stale.status).toBe(409);
      expect(calls.some((entry) => entry.name === 'test:createAccount')).toBe(false);

      const terms = { ...testAcceptance(), ip: '192.0.2.1', user_agent: 'Test browser' };
      const created = await call('POST', '/v1/connected_accounts', {
        ...seller,
        tos_acceptance: terms,
      });
      expect(created.status).toBe(201);
      expect(created.json.tos_acceptance).toEqual({
        date: terms.date,
        terms_version: terms.terms_version,
      });
      expect(calls.find((entry) => entry.name === 'test:createAccount')?.request).toMatchObject({
        email: seller.email,
        businessProfile: seller.business_profile,
      });
      const account = must(
        await findAccountByPublicId(gatewayDb(), platform.id, String(created.json.id)),
      );
      const headers = { 'Peable-Account': account.publicId, 'Idempotency-Key': 'embedded-fresh' };
      const components = ['account_onboarding', 'notification_banner'];
      const first = await call('POST', '/v1/account_sessions', { components }, headers);
      expect(first.status).toBe(201);
      expect(first.json).toMatchObject({ account: account.publicId, livemode: false, components });
      const second = await call('POST', '/v1/account_sessions', { components }, headers);
      expect(second.status).toBe(201);
      expect(second.json.client_secret).not.toBe(first.json.client_secret);
      expect(calls.filter((entry) => entry.name === 'test:accountSession')).toHaveLength(2);
      expect(calls.find((entry) => entry.name === 'test:accountSession')?.request).toEqual({
        providerAccountId: account.providerAccountId,
        components,
      });
      as('app_embedded_other');
      const foreign = await call('POST', '/v1/account_sessions', { components }, headers);
      expect(foreign.status).toBe(403);
      expect(calls.filter((entry) => entry.name === 'test:accountSession')).toHaveLength(2);
    });
  });

  describe('charge models', () => {
    test('an independent merchant charges its own connected account with a 2% fee', async () => {
      const { providerAccountId } = await onboardedMerchant('app_direct');
      calls.length = 0;
      const created = await call('POST', '/v1/payment_intents', {
        amount: '10000',
        rail: 'card',
        currency: 'EUR',
      });
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({
        application_fee_amount: '200',
        transfer_data: null,
        on_behalf_of: null,
      });
      expect(calls.find((entry) => entry.name === 'test:account_scope')?.request).toBe(
        providerAccountId,
      );
      const request = calls.find((entry) => entry.name === 'test:createPayment')?.request;
      expect(request).toMatchObject({ applicationFeeAmount: '200' });
      expect(request).not.toHaveProperty('transferDestination');
    });

    test('an Oxy first-party merchant: a platform charge with no fee, whatever its account', async () => {
      as('app_first_party', 'development', true);
      const merchant = await seedMerchant({ oxyAppId: 'app_first_party' });
      const created = await call('POST', '/v1/payment_intents', {
        amount: '5000',
        rail: 'card',
        currency: 'EUR',
      });
      expect(created.status).toBe(201);
      expect(created.json.transfer_data).toBeNull();
      expect(created.json.application_fee_amount).toBeNull();
      const request = calls.find((c) => c.name === 'test:createPayment')?.request as Record<
        string,
        unknown
      >;
      expect(request.transferDestination).toBeUndefined();
      expect(request.applicationFeeAmount).toBeUndefined();
      // The verified authority is mirrored onto the merchant.
      const rows = await gatewayDb().execute(
        sql`select first_party from merchants where id = ${merchant.id}`,
      );
      expect(rows[0]?.first_party).toBe(true);
    });

    test('a marketplace needs the named seller to be chargeable before making a direct charge', async () => {
      as('app_market');
      const merchant = await seedMerchant({ oxyAppId: 'app_market' });
      const base = { amount: '5025', rail: 'card', currency: 'EUR' };
      const seller = await call('POST', '/v1/connected_accounts', {
        external_ref: 'store_9',
        country: 'ES',
        business_type: 'individual',
        tos_acceptance: testAcceptance(),
      });
      expect(seller.status).toBe(201);
      const other = await call('POST', '/v1/connected_accounts', {
        external_ref: 'store_10',
        country: 'ES',
        business_type: 'individual',
        tos_acceptance: testAcceptance(),
      });
      expect(other.status).toBe(201);
      const firstSeller = must(
        await findAccountByPublicId(gatewayDb(), merchant.id, String(seller.json.id)),
      );
      const secondSeller = must(
        await findAccountByPublicId(gatewayDb(), merchant.id, String(other.json.id)),
      );
      accountState.set(must(firstSeller.providerAccountId), {
        chargesEnabled: true,
        payoutsEnabled: false,
        interval: 'daily',
      });

      const missing = await call('POST', '/v1/payment_intents', base);
      expect(missing.json.error?.param).toBe('connected_account');
      const unready = await call('POST', '/v1/payment_intents', {
        ...base,
        connected_account: secondSeller.publicId,
      });
      expect(unready.status).toBe(409);
      const legacy = await call('POST', '/v1/payment_intents', {
        ...base,
        transfer_data: { destination: firstSeller.publicId },
      });
      expect(legacy.status).toBe(400);
      expect(calls.some((entry) => entry.name === 'test:createPayment')).toBe(false);

      const routed = await call('POST', '/v1/payment_intents', {
        ...base,
        connected_account: firstSeller.publicId,
      });
      expect(routed.status).toBe(201);
      expect(routed.json).toMatchObject({
        connected_account: firstSeller.publicId,
        application_fee_amount: '101',
        transfer_data: null,
        on_behalf_of: null,
        client_action: { provider_account: firstSeller.providerAccountId },
      });
      expect(calls.find((entry) => entry.name === 'test:account_scope')?.request).toBe(
        firstSeller.providerAccountId,
      );
    });
  });

  test('checkout charges a single seller and accepts payment events only from that account', async () => {
    as('app_checkout_market');
    const platform = await seedMerchant({ oxyAppId: 'app_checkout_market' });
    const createSeller = async (externalRef: string) => {
      const result = await call('POST', '/v1/connected_accounts', {
        external_ref: externalRef,
        country: 'ES',
        tos_acceptance: testAcceptance(),
      });
      expect(result.status).toBe(201);
      const account = must(
        await findAccountByPublicId(gatewayDb(), platform.id, String(result.json.id)),
      );
      accountState.set(must(account.providerAccountId), {
        chargesEnabled: true,
        payoutsEnabled: false,
        interval: 'daily',
      });
      return account;
    };
    const seller = await createSeller('checkout_seller');
    const other = await createSeller('checkout_other');
    const line = (connected_account: string) => ({
      connected_account,
      quantity: 1,
      price_data: { currency: 'EUR', unit_amount: '5000', product_data: { name: 'Seat' } },
    });
    const createCheckout = (sellers: string[]) =>
      call('POST', '/v1/checkout_sessions', {
        line_items: sellers.map(line),
        success_url: 'https://marketplace.example/order',
      });
    const mixed = await createCheckout([seller.publicId, other.publicId]);
    expect(mixed.status).toBe(409);
    expect(mixed.json.error?.param).toBe('line_items');
    expect(calls.some((entry) => entry.name === 'test:createPayment')).toBe(false);

    for (const owner of [seller, other]) {
      const checkout = await createCheckout([owner.publicId]);
      expect(checkout.status).toBe(201);
      const secret = decodeURIComponent(String(checkout.json.url).split('#cs=')[1] ?? '');
      const headers = { 'X-Peable-Client-Secret': secret };
      const path = `/v1/checkout_sessions/${String(checkout.json.id)}/public`;
      const updated = await call(
        'POST',
        path,
        { customer_details: { email: 'payer@example.test' } },
        headers,
      );
      expect(updated.status).toBe(200);
      expect(updated.json.provider_account).toBe(owner.providerAccountId);
      const paid = await call('POST', `${path}/confirm`, {}, headers);
      expect(paid.status).toBe(200);
      expect(paid.json.payment_intent).toMatchObject({
        connected_account: owner.publicId,
        application_fee_amount: '100',
        transfer_data: null,
      });
      const intent = must(
        await findIntentByPublicId(gatewayDb(), String((paid.json.payment_intent as Json).id)),
      );
      const ids = { payment_intent: must(intent.providerObjectId) };
      const wrong = await processProviderEvent(
        await storeEvent('payment_intent.succeeded', ids, 'acct_wrong'),
      );
      expect(wrong.kind).toBe('failed');
      const correct = await processProviderEvent(
        await storeEvent('payment_intent.succeeded', ids, owner.providerAccountId),
      );
      expect(correct.kind).toBe('applied');
      const listed = await call('GET', `/v1/payment_intents?connected_account=${owner.publicId}`);
      expect(listed.json.data).toMatchObject([
        { id: intent.publicId, application_fee_amount: '100', application_fee_rate_bps: 200 },
      ]);
    }
    expect(calls.filter((entry) => entry.name === 'test:createPayment')).toHaveLength(2);
  });

  describe('the third-party live gate', () => {
    test('a live third-party merchant cannot open an account or take a destination charge until the flag opens', async () => {
      as('app_live', 'production');
      await seedMerchant({ oxyAppId: 'app_live', environment: 'production', network: 'mainnet' });
      const refused = await call('POST', '/v1/account', {
        country: 'ES',
        business_type: 'company',
        tos_acceptance: testAcceptance(),
      });
      expect(refused.status).toBe(403);
      expect(refused.json.error?.code).toBe('live_payments_gated');
      expect(calls.some((c) => c.name === 'live:createAccount')).toBe(false);

      config.orbit.thirdPartyLivePayments = true;
      const opened = await call('POST', '/v1/account', {
        country: 'ES',
        business_type: 'company',
        tos_acceptance: testAcceptance(),
      });
      expect(opened.status).toBe(201);
      expect(opened.json.livemode).toBe(true);
    });

    test('an Oxy first-party merchant opens its own account without the gate', async () => {
      as('app_live_oxy', 'production', true);
      await seedMerchant({
        oxyAppId: 'app_live_oxy',
        environment: 'production',
        network: 'mainnet',
      });
      const opened = await call('POST', '/v1/account', {
        country: 'ES',
        business_type: 'company',
        tos_acceptance: testAcceptance(),
      });
      expect(opened.status).toBe(201);
    });

    /** A seller of the merchant the credential is currently speaking for. */
    async function openSeller(
      merchantId: string,
      externalRef: string,
      payable: boolean,
    ): Promise<string> {
      const liveGate = config.orbit.thirdPartyLivePayments;
      config.orbit.thirdPartyLivePayments = true;
      const created = await call('POST', '/v1/connected_accounts', {
        external_ref: externalRef,
        country: 'ES',
        business_type: 'individual',
        tos_acceptance: testAcceptance(),
      }).finally(() => {
        config.orbit.thirdPartyLivePayments = liveGate;
      });
      expect(created.status).toBe(201);
      const sellerId = String(created.json.id);
      if (!payable) return sellerId;
      const row = must(await findAccountByPublicId(gatewayDb(), merchantId, sellerId));
      accountState.set(must(row.providerAccountId), {
        chargesEnabled: true,
        payoutsEnabled: true,
        interval: 'manual',
      });
      const refreshed = await call('POST', `/v1/connected_accounts/${sellerId}/refresh`);
      expect(refreshed.status).toBe(200);
      return sellerId;
    }

    test('a live first-party own sale, with no seller, is a platform charge', async () => {
      as('app_live_own_sale', 'production', true);
      await seedMerchant({
        oxyAppId: 'app_live_own_sale',
        environment: 'production',
        network: 'mainnet',
      });
      const created = await call('POST', '/v1/payment_intents', {
        amount: '5000',
        rail: 'card',
        currency: 'EUR',
      });
      expect(created.status).toBe(201);
      expect(created.json.livemode).toBe(true);
      expect(created.json.transfer_data).toBeNull();
      expect(created.json.on_behalf_of).toBeNull();
      expect(created.json.application_fee_amount).toBeNull();
    });

    test('a live third-party charge cannot fall back to the platform account', async () => {
      as('app_live_third_own', 'production');
      await seedMerchant({
        oxyAppId: 'app_live_third_own',
        environment: 'production',
        network: 'mainnet',
      });
      const create = () =>
        call('POST', '/v1/payment_intents', {
          amount: '5000',
          rail: 'card',
          currency: 'EUR',
        });
      expect((await create()).json.error?.code).toBe('live_payments_gated');
      config.orbit.thirdPartyLivePayments = true;
      expect((await create()).json.error?.code).toBe('account_not_ready');
      expect(calls.some((entry) => entry.name === 'live:createPayment')).toBe(false);
    });

    test('a live first-party marketplace cannot charge or route funds to a seller', async () => {
      as('app_live_market', 'production', true);
      const merchant = await seedMerchant({
        oxyAppId: 'app_live_market',
        environment: 'production',
        network: 'mainnet',
      });
      const sellerId = await openSeller(merchant.id, 'store_live_market', false);
      calls.length = 0;
      const platform = await call('POST', '/v1/payment_intents', {
        amount: '5000',
        rail: 'card',
        currency: 'EUR',
      });
      expect(platform.status).toBe(403);
      expect(platform.json.error?.code).toBe('live_payments_gated');
      const destination = await call('POST', '/v1/payment_intents', {
        amount: '5000',
        rail: 'card',
        currency: 'EUR',
        transfer_data: { destination: sellerId },
        on_behalf_of: sellerId,
      });
      expect(destination.status).toBe(403);
      expect(destination.json.error?.code).toBe('live_payments_gated');
      expect(calls.some((entry) => entry.name.endsWith(':createPayment'))).toBe(false);
    });

    test('the gate still needs the specific seller and active capabilities when opened', async () => {
      as('app_live_ready', 'production', true);
      const merchant = await seedMerchant({
        oxyAppId: 'app_live_ready',
        environment: 'production',
        network: 'mainnet',
      });
      const ready = await openSeller(merchant.id, 'store_live_ready', true);
      const unready = await openSeller(merchant.id, 'store_live_unready', false);
      const base = { amount: '5000', rail: 'card', currency: 'EUR' };
      config.orbit.thirdPartyLivePayments = true;
      expect((await call('POST', '/v1/payment_intents', base)).status).toBe(409);
      expect(
        (await call('POST', '/v1/payment_intents', { ...base, connected_account: unready })).status,
      ).toBe(409);
      const direct = await call('POST', '/v1/payment_intents', {
        ...base,
        connected_account: ready,
      });
      expect(direct.status).toBe(201);
      expect(direct.json).toMatchObject({
        connected_account: ready,
        transfer_data: null,
        livemode: true,
      });
    });

    test('a live payout to a connected seller is gated for a first-party marketplace', async () => {
      as('app_live_seller_payout', 'production', true);
      const merchant = await seedMerchant({
        oxyAppId: 'app_live_seller_payout',
        environment: 'production',
        network: 'mainnet',
      });
      const sellerId = await openSeller(merchant.id, 'store_live_payout', true);
      const headers = { 'Peable-Account': sellerId };
      const refused = await call(
        'POST',
        '/v1/payouts',
        { amount: '100', currency: 'EUR' },
        headers,
      );
      expect(refused.status).toBe(403);
      expect(refused.json.error?.code).toBe('live_payments_gated');
      expect(calls.some((entry) => entry.name.endsWith(':createPayout'))).toBe(false);
      config.orbit.thirdPartyLivePayments = true;
      try {
        const allowed = await call(
          'POST',
          '/v1/payouts',
          { amount: '100', currency: 'EUR' },
          headers,
        );
        expect(allowed.status).toBe(201);
        expect(allowed.json.object).toBe('payout');
      } finally {
        config.orbit.thirdPartyLivePayments = false;
      }
    });
  });

  describe('application fees', () => {
    test('mirrors the direct application fee and a refund of that fee', async () => {
      const { merchant, account } = await onboardedMerchant('app_fees');
      as('app_fees');
      const created = await call('POST', '/v1/payment_intents', {
        amount: '10000',
        rail: 'card',
        currency: 'EUR',
      });
      const intent = must(await findIntentByPublicId(gatewayDb(), String(created.json.id)));
      await linkProviderCharge(gatewayDb(), intent.id, 'stripe', 'ch_fees_1');
      await updateIntentState(gatewayDb(), intent.id, {
        from: 'requires_payment_method',
        status: 'succeeded',
        amountReceived: '10000',
      });
      providerFees.set('fee_provider_1', {
        providerObjectId: 'fee_provider_1',
        amount: '320',
        currency: 'EUR',
        chargeObjectId: 'ch_fees_1',
        accountObjectId: null,
        refunds: [],
        created: new Date(),
      });
      const outcome = await processProviderEvent(
        await storeEvent('application_fee.created', { application_fee: 'fee_provider_1' }),
      );
      expect(outcome.kind).toBe('noop');
      const list = await call('GET', '/v1/application_fees');
      expect(list.status).toBe(200);
      const data = list.json.data as Record<string, unknown>[];
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        object: 'application_fee',
        amount: '320',
        amount_refunded: '0',
        account: account.publicId,
        payment_intent: intent.publicId,
      });
      expect(
        await storedEvents({ merchantId: merchant.id, type: 'application_fee.created' }),
      ).toHaveLength(1);

      // A redelivery records nothing twice.
      await processProviderEvent(
        await storeEvent('application_fee.created', { application_fee: 'fee_provider_1' }),
      );
      expect(
        await storedEvents({ merchantId: merchant.id, type: 'application_fee.created' }),
      ).toHaveLength(1);

      const refund = await call('POST', '/v1/refunds', {
        payment_intent: intent.publicId,
        external_ref: 'refund_fees_1',
        amount: '5000',
        reason: 'requested_by_customer',
        refund_application_fee: true,
        metadata: { order: '42' },
      });
      expect(refund.status).toBe(201);
      expect(refund.json.reason).toBe('requested_by_customer');
      expect(refund.json.metadata).toEqual({ order: '42' });
      expect(calls.find((c) => c.name === 'test:refund')?.request).toMatchObject({
        reason: 'requested_by_customer',
        refundApplicationFee: true,
      });

      const patched = await call('POST', `/v1/refunds/${String(refund.json.id)}`, {
        metadata: { order: '', note: 'x' },
      });
      expect(patched.json.metadata).toEqual({ note: 'x' });
      const canceled = await call('POST', `/v1/refunds/${String(refund.json.id)}/cancel`);
      expect(canceled.status).toBe(200);
      expect(canceled.json.status).toBe('canceled');

      must(providerFees.get('fee_provider_1')).refunds.push({
        providerObjectId: 'fr_provider_1',
        amount: '160',
        currency: 'EUR',
        created: new Date(),
      });
      await processProviderEvent(
        await storeEvent('application_fee.refunded', { application_fee: 'fee_provider_1' }),
      );
      const fee = await call('GET', `/v1/application_fees/${String(data[0]?.id)}`);
      expect(fee.json.amount_refunded).toBe('160');
      expect(fee.json.refunded).toBe(false);
      expect((fee.json.refunds as { data: unknown[] }).data).toHaveLength(1);
      expect(
        await storedEvents({ merchantId: merchant.id, type: 'application_fee.refunded' }),
      ).toHaveLength(1);
    });
  });

  describe('the ledger', () => {
    test('journals sum to zero, ingestion is idempotent, a release moves pending to available', async () => {
      const { account, providerAccountId } = await onboardedMerchant('app_ledger');
      providerTxns.set(providerAccountId, [
        txn('txn_p_1'),
        txn('txn_p_2', {
          amount: '-2000',
          fee: '0',
          net: '-2000',
          type: 'payment_refund',
          reportingCategory: 'refund',
          status: 'available',
          feeDetails: [],
        }),
      ]);
      const first = await syncAccountLedger(
        must(await asCardAccount(account.publicId, 'app_ledger')),
      );
      expect(first.created).toBe(2);
      const again = await syncAccountLedger(
        must(await asCardAccount(account.publicId, 'app_ledger')),
      );
      expect(again).toEqual({ created: 0, released: 0, mismatched: 0 });
      expect(await journalSums()).toEqual([]);

      as('app_ledger');
      let balance = await call('GET', '/v1/balance');
      expect(balance.status).toBe(200);
      expect(balance.json.pending).toEqual([{ amount: '9680', currency: 'EUR' }]);
      expect(balance.json.available).toEqual([{ amount: '-2000', currency: 'EUR' }]);
      expect(balance.json.account).toBe(account.publicId);

      // The provider releases the charge's funds.
      must(providerTxns.get(providerAccountId))[0] = txn('txn_p_1', { status: 'available' });
      const released = await syncAccountLedger(
        must(await asCardAccount(account.publicId, 'app_ledger')),
      );
      expect(released.released).toBe(1);
      balance = await call('GET', '/v1/balance');
      expect(balance.json.available).toEqual([{ amount: '7680', currency: 'EUR' }]);
      expect(balance.json.pending).toEqual([{ amount: '0', currency: 'EUR' }]);
      expect(await journalSums()).toEqual([]);

      const list = await call('GET', '/v1/balance_transactions?type=payment');
      const rows = list.json.data as Record<string, unknown>[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        object: 'balance_transaction',
        amount: '10000',
        fee: '320',
        net: '9680',
        status: 'available',
        fee_details: [{ amount: '320', currency: 'EUR', type: 'application_fee' }],
      });
      expect(JSON.stringify(list.json)).not.toContain('txn_p_');
    });

    test('a first-party merchant reads its platform charges, attributed one by one', async () => {
      as('app_fp_ledger', 'development', true);
      const merchant = await seedMerchant({ oxyAppId: 'app_fp_ledger' });
      await call('GET', '/v1/balance'); // mirrors first_party onto the row
      const intent = await seedIntent(merchant, { rail: 'card', amount: '5000' });
      await linkProviderObject(gatewayDb(), intent.id, 'stripe', 'pi_fp_1');
      await linkProviderCharge(gatewayDb(), intent.id, 'stripe', 'ch_fp_1');
      chargeTxns.set('ch_fp_1', [
        txn('txn_fp_1', {
          amount: '5000',
          fee: '175',
          net: '4825',
          type: 'charge',
          sourceObjectId: 'ch_fp_1',
          sourceKind: 'charge',
          feeDetails: [{ amount: '175', currency: 'EUR', type: 'processing_fee' }],
        }),
      ]);
      const { syncPlatformChargeLedger } = await import('../../services/money/ledger');
      await syncPlatformChargeLedger(
        must(await findIntentByPublicId(gatewayDb(), intent.publicId)),
      );
      const balance = await call('GET', '/v1/balance');
      expect(balance.status).toBe(200);
      expect(balance.json.account).toBeNull();
      expect(balance.json.pending).toEqual([{ amount: '4825', currency: 'EUR' }]);
      const list = await call('GET', '/v1/balance_transactions');
      expect((list.json.data as { source: string }[])[0]?.source).toBe(intent.publicId);
    });

    test('FairCoin payments are informational entries, rewound by a reorg', async () => {
      as('app_fair');
      const merchant = await seedMerchant({ oxyAppId: 'app_fair' });
      const intent = await seedIntent(merchant, { amount: '250000000' });
      await transitionIntent(intent.id, {
        from: 'requires_action',
        status: 'processing',
        txid: 'ab'.repeat(32),
      });
      await transitionIntent(intent.id, {
        from: 'processing',
        status: 'succeeded',
        amountReceived: '250000000',
      });
      const fair = await gatewayDb().execute(
        sql`select status, type, amount from balance_transactions where payment_intent_id = ${intent.id}`,
      );
      expect(fair.map((row) => [row.status, row.type, row.amount])).toEqual([
        ['informational', 'faircoin_payment', '250000000'],
      ]);
      // A reorg rewinds it, and the informational sum follows.
      await transitionIntent(intent.id, { from: 'succeeded', status: 'processing' });
      const sums = await gatewayDb().execute(
        sql`select balance_type, sum(amount::numeric)::text as total from ledger_entries where merchant_id = ${merchant.id} group by balance_type order by balance_type`,
      );
      expect(sums.map((row) => [row.balance_type, row.total])).toEqual([
        ['external', '0'],
        ['informational', '0'],
      ]);
      expect(await journalSums()).toEqual([]);
    });
  });

  describe('payouts', () => {
    test('mirrored from events, instructed on a manual schedule, reconciled to their transactions', async () => {
      const { merchant, account, providerAccountId } = await onboardedMerchant('app_payouts');
      providerPayouts.set('po_provider_1', {
        providerObjectId: 'po_provider_1',
        amount: '9680',
        currency: 'EUR',
        status: 'pending',
        method: 'standard',
        type: 'bank_account',
        automatic: true,
        arrivalDate: new Date('2026-11-12T00:00:00Z'),
        description: null,
        statementDescriptor: null,
        failureCode: null,
        created: new Date(),
        account: providerAccountId,
      });
      await processProviderEvent(
        await storeEvent(
          'payout.created',
          { payout: 'po_provider_1', account: providerAccountId },
          providerAccountId,
        ),
      );
      as('app_payouts');
      let list = await call('GET', '/v1/payouts');
      const payouts = list.json.data as Record<string, unknown>[];
      expect(payouts).toHaveLength(1);
      expect(payouts[0]).toMatchObject({
        status: 'pending',
        automatic: true,
        account: account.publicId,
      });
      const payoutId = String(payouts[0]?.id);

      // Paid: its transactions are read with the payout filter and attached.
      providerTxns.set(providerAccountId, [
        txn('txn_po_1', { status: 'available' }),
        txn('txn_po_2', {
          amount: '-9680',
          fee: '0',
          net: '-9680',
          type: 'payout',
          reportingCategory: 'payout',
          status: 'available',
          sourceObjectId: 'po_provider_1',
          sourceKind: 'payout',
          feeDetails: [],
        }),
      ]);
      payoutOfTxn.set('txn_po_1', 'po_provider_1');
      payoutOfTxn.set('txn_po_2', 'po_provider_1');
      must(providerPayouts.get('po_provider_1')).status = 'paid';
      await processProviderEvent(
        await storeEvent(
          'payout.paid',
          { payout: 'po_provider_1', account: providerAccountId },
          providerAccountId,
        ),
      );
      const types = (await storedEvents({ merchantId: merchant.id }))
        .map(({ event }) => event.type)
        .filter((type) => type.startsWith('payout.'));
      expect(types).toEqual(['payout.created', 'payout.paid']);

      const report = await call('GET', `/v1/reports/payout_reconciliation?payout=${payoutId}`);
      expect(report.status).toBe(200);
      expect(report.json.status).toBe('complete');
      expect(report.json.summary).toEqual({ count: 2, amount: '320', fee: '320', net: '0' });
      const detail = await call('GET', `/v1/payouts/${payoutId}`);
      expect(detail.json.balance_transaction).toMatch(/^txn_/);

      // An automatic schedule refuses an instruction; a manual one forwards it.
      const refused = await call('POST', '/v1/payouts', { amount: '100', currency: 'EUR' });
      expect(refused.status).toBe(400);
      expect(refused.json.error?.code).toBe('payout_not_allowed');
      await call('POST', '/v1/account', {
        settings: { payouts: { schedule: { interval: 'manual' } } },
      });
      const instructed = await call('POST', '/v1/payouts', { amount: '100', currency: 'EUR' });
      expect(instructed.status).toBe(201);
      expect(instructed.json).toMatchObject({ status: 'pending', automatic: false, amount: '100' });
      const canceled = await call('POST', `/v1/payouts/${String(instructed.json.id)}/cancel`);
      expect(canceled.json.status).toBe('canceled');
      list = await call('GET', '/v1/payouts?status=canceled');
      expect((list.json.data as unknown[]).length).toBe(1);
    });
  });

  describe('reconciliation', () => {
    test('records a transaction the ledger lacks, ingests afterwards, and resolves on the next run', async () => {
      const { merchant, account, providerAccountId } = await onboardedMerchant('app_recon');
      const card = must(await asCardAccount(account.publicId, 'app_recon'));
      providerTxns.set(providerAccountId, [txn('txn_recon_1')]);
      const first = await reconcileAccount(card, new Date());
      expect(first.newMismatches).toBe(1);
      const open = await gatewayDb().execute(
        sql`select kind, resolved_at from reconciliation_mismatches where merchant_id = ${merchant.id}`,
      );
      expect(open.map((row) => [row.kind, row.resolved_at])).toEqual([['missing_in_ledger', null]]);

      const second = await reconcileAccount(
        must(await asCardAccount(account.publicId, 'app_recon')),
        new Date(Date.now() + 1000),
      );
      expect(second.newMismatches).toBe(0);
      expect(second.resolved).toBe(1);
    });

    test('an amount the provider changed is a mismatch, never an overwrite', async () => {
      const { merchant, account, providerAccountId } = await onboardedMerchant('app_recon_amount');
      providerTxns.set(providerAccountId, [txn('txn_amount_1')]);
      await syncAccountLedger(must(await asCardAccount(account.publicId, 'app_recon_amount')));
      providerTxns.set(providerAccountId, [txn('txn_amount_1', { amount: '10001', net: '9681' })]);
      const outcome = await syncAccountLedger(
        must(await asCardAccount(account.publicId, 'app_recon_amount')),
      );
      expect(outcome.mismatched).toBe(1);
      const stored = await gatewayDb().execute(
        sql`select amount from balance_transactions where provider_object_id = 'txn_amount_1'`,
      );
      expect(stored[0]?.amount).toBe('10000');
      const kinds = await gatewayDb().execute(
        sql`select kind from reconciliation_mismatches where merchant_id = ${merchant.id}`,
      );
      expect(kinds.map((row) => row.kind)).toEqual(['amount_mismatch']);
    });
  });

  describe('Peable-Account', () => {
    test("a platform reads its seller's balance; another merchant's account is refused; elsewhere the header is refused", async () => {
      as('app_platform');
      const platform = await seedMerchant({ oxyAppId: 'app_platform' });
      const seller = await call('POST', '/v1/connected_accounts', {
        external_ref: 'seller_1',
        country: 'ES',
        business_type: 'individual',
        tos_acceptance: testAcceptance(),
      });
      const sellerRow = must(
        await findAccountByPublicId(gatewayDb(), platform.id, String(seller.json.id)),
      );
      providerTxns.set(must(sellerRow.providerAccountId), [txn('txn_seller_1')]);
      await syncAccountLedger(must(await asCardAccount(String(seller.json.id), 'app_platform')));

      const balance = await call('GET', '/v1/balance', undefined, {
        'Peable-Account': String(seller.json.id),
      });
      expect(balance.status).toBe(200);
      expect(balance.json.account).toBe(seller.json.id);
      expect(balance.json.pending).toEqual([{ amount: '9680', currency: 'EUR' }]);
      const sellerAccount = await call('GET', '/v1/account', undefined, {
        'Peable-Account': String(seller.json.id),
      });
      expect(sellerAccount.json.type).toBe('connected');

      as('app_other');
      await seedMerchant({ oxyAppId: 'app_other' });
      const foreign = await call('GET', '/v1/balance', undefined, {
        'Peable-Account': String(seller.json.id),
      });
      expect(foreign.status).toBe(403);
      expect(foreign.json.error?.param).toBe('Peable-Account');

      const misplaced = await call('GET', '/v1/payment_intents', undefined, {
        'Peable-Account': String(seller.json.id),
      });
      expect(misplaced.status).toBe(400);
      expect(misplaced.json.error?.param).toBe('Peable-Account');
    });
  });
  describe("a platform sets the application fee on its sellers' direct charges (ADR 0015 §3)", () => {
    /** A platform merchant (the credential now speaking for it) with one chargeable seller. */
    async function platformWithSeller(appId: string, firstParty: boolean, ref = 'store_fee') {
      as(appId, 'development', firstParty);
      const platform = await seedMerchant({ oxyAppId: appId });
      const seller = await openSeller(platform.id, ref);
      return { platform, seller };
    }
    async function openSeller(merchantId: string, ref: string, chargeable = true) {
      const created = await call('POST', '/v1/connected_accounts', {
        external_ref: ref,
        country: 'ES',
        business_type: 'individual',
        tos_acceptance: testAcceptance(),
      });
      expect(created.status).toBe(201);
      const row = must(
        await findAccountByPublicId(gatewayDb(), merchantId, String(created.json.id)),
      );
      accountState.set(must(row.providerAccountId), {
        chargesEnabled: chargeable,
        payoutsEnabled: false,
        interval: 'daily',
      });
      return row;
    }
    const card = (amount: string, extra: Record<string, unknown> = {}) => ({
      amount,
      rail: 'card',
      currency: 'EUR',
      ...extra,
    });
    const providerPayment = () =>
      calls.find((entry) => entry.name === 'test:createPayment')?.request as Record<
        string,
        unknown
      >;
    /** Mark a created direct charge captured, as the provider's success event would. */
    async function succeed(publicId: string, amount: string, charge: string) {
      const intent = must(await findIntentByPublicId(gatewayDb(), publicId));
      await linkProviderCharge(gatewayDb(), intent.id, 'stripe', charge);
      await updateIntentState(gatewayDb(), intent.id, {
        from: 'requires_payment_method',
        status: 'succeeded',
        amountReceived: amount,
      });
      return must(await findIntentByPublicId(gatewayDb(), publicId));
    }

    test('an Oxy first-party platform sets its own commission, and the provider is sent exactly it', async () => {
      const { seller } = await platformWithSeller('app_fee_oxy', true);
      calls.length = 0;
      const created = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '750' }),
      );
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({
        connected_account: seller.publicId,
        application_fee_amount: '750',
        transfer_data: null,
        on_behalf_of: null,
      });
      // A fee the platform set is not Peable's rate, and is not presented as it.
      expect(created.json).not.toHaveProperty('application_fee_rate_bps');
      expect(providerPayment()).toMatchObject({ applicationFeeAmount: '750' });
      expect(calls.find((entry) => entry.name === 'test:account_scope')?.request).toBe(
        seller.providerAccountId,
      );
      const stored = must(await findIntentByPublicId(gatewayDb(), String(created.json.id)));
      expect(stored.applicationFeeAmount).toBe('750');
      expect(stored.chargeAccountId).toBe(seller.id);
    });

    test('without application_fee_amount Peable’s default applies, and names its rate', async () => {
      const { seller } = await platformWithSeller('app_fee_default', true);
      const created = await call(
        'POST',
        '/v1/payment_intents',
        card('5025', { connected_account: seller.publicId }),
      );
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({
        application_fee_amount: '101',
        application_fee_rate_bps: 200,
      });
      // Setting the default explicitly is the default: the rate stays true.
      const explicit = await call(
        'POST',
        '/v1/payment_intents',
        card('5025', { connected_account: seller.publicId, application_fee_amount: '101' }),
      );
      expect(explicit.json).toMatchObject({
        application_fee_amount: '101',
        application_fee_rate_bps: 200,
      });
    });

    test('a fee of 0 takes no fee, and the whole amount is a legal fee', async () => {
      const { seller } = await platformWithSeller('app_fee_bounds', true);
      calls.length = 0;
      const none = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '0' }),
      );
      expect(none.status).toBe(201);
      expect(none.json.application_fee_amount).toBeNull();
      expect(none.json).not.toHaveProperty('application_fee_rate_bps');
      expect(providerPayment()).not.toHaveProperty('applicationFeeAmount');
      const all = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '5000' }),
      );
      expect(all.status).toBe(201);
      expect(all.json.application_fee_amount).toBe('5000');
    });

    test('refuses a fee that is not a canonical non-negative integer string or exceeds the amount', async () => {
      const { seller } = await platformWithSeller('app_fee_invalid', true);
      calls.length = 0;
      for (const fee of ['-1', '1.5', '01', '1e3', '', ' 5', 'abc']) {
        const refused = await call(
          'POST',
          '/v1/payment_intents',
          card('5000', { connected_account: seller.publicId, application_fee_amount: fee }),
        );
        expect(refused.status).toBe(400);
      }
      const numeric = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: 100 }),
      );
      expect(numeric.status).toBe(400);
      const over = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '5001' }),
      );
      expect(over.status).toBe(400);
      expect(over.json.error).toMatchObject({
        code: 'parameter_invalid',
        param: 'application_fee_amount',
      });
      expect(calls.some((entry) => entry.name === 'test:createPayment')).toBe(false);
    });

    test('a fee needs the platform’s own seller: none, another platform’s and an unready one are refused', async () => {
      const { platform, seller: _own } = await platformWithSeller('app_fee_owner', true);
      const unready = await openSeller(platform.id, 'store_unready', false);
      // Another platform's seller.
      as('app_fee_foreign', 'development', true);
      const foreign = await seedMerchant({ oxyAppId: 'app_fee_foreign' });
      const foreignSeller = await openSeller(foreign.id, 'store_foreign');
      as('app_fee_owner', 'development', true);
      calls.length = 0;

      const withoutSeller = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { application_fee_amount: '500' }),
      );
      expect(withoutSeller.status).toBe(400);
      expect(withoutSeller.json.error?.param).toBe('application_fee_amount');

      const unowned = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: foreignSeller.publicId, application_fee_amount: '500' }),
      );
      expect(unowned.status).toBe(400);
      expect(unowned.json.error?.code).toBe('resource_missing');

      const notReady = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: unready.publicId, application_fee_amount: '500' }),
      );
      expect(notReady.status).toBe(409);
      expect(notReady.json.error?.code).toBe('account_not_ready');
      expect(calls.some((entry) => entry.name === 'test:createPayment')).toBe(false);
    });

    test('an independent merchant charging its own account cannot set a fee', async () => {
      await onboardedMerchant('app_fee_independent');
      const refused = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { application_fee_amount: '0' }),
      );
      expect(refused.status).toBe(400);
      expect(refused.json.error?.param).toBe('application_fee_amount');
    });

    test('another platform sets a fee of at least Peable’s default, never less', async () => {
      const { seller } = await platformWithSeller('app_fee_third_party', false);
      const below = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '99' }),
      );
      expect(below.status).toBe(400);
      expect(below.json.error).toMatchObject({
        code: 'parameter_invalid',
        param: 'application_fee_amount',
      });
      const zero = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '0' }),
      );
      expect(zero.status).toBe(400);
      const atDefault = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '100' }),
      );
      expect(atDefault.status).toBe(201);
      const above = await call(
        'POST',
        '/v1/payment_intents',
        card('5000', { connected_account: seller.publicId, application_fee_amount: '900' }),
      );
      expect(above.status).toBe(201);
      expect(above.json.application_fee_amount).toBe('900');
    });

    test('the legacy destination-charge parameters stay refused beside a fee', async () => {
      const { seller } = await platformWithSeller('app_fee_legacy', true);
      for (const extra of [
        { transfer_data: { destination: seller.publicId } },
        { on_behalf_of: seller.publicId },
      ]) {
        const refused = await call(
          'POST',
          '/v1/payment_intents',
          card('5000', {
            connected_account: seller.publicId,
            application_fee_amount: '500',
            ...extra,
          }),
        );
        expect(refused.status).toBe(400);
      }
    });

    test('a FairCoin payment takes no application fee', async () => {
      await platformWithSeller('app_fee_faircoin', true);
      const refused = await call('POST', '/v1/payment_intents', {
        amount: '100000000',
        rail: 'faircoin',
        network: 'testnet',
        application_fee_amount: '500',
      });
      expect(refused.status).toBe(400);
      expect(refused.json.error?.param).toBe('application_fee_amount');
    });

    test('a replayed operation key with a different fee is a conflict, with the same fee it is the payment', async () => {
      const { platform, seller } = await platformWithSeller('app_fee_replay', true);
      const { createIntent } = await import('../../services/createIntent');
      const input = {
        merchant: platform,
        amount: '5000',
        rail: 'card' as const,
        currency: 'EUR' as const,
        connectedAccount: seller.publicId,
        idempotencyKey: 'fee-replay-1',
      };
      const first = await createIntent({ ...input, applicationFeeAmount: '700' });
      const again = await createIntent({ ...input, applicationFeeAmount: '700' });
      expect(again.reused).toBe(true);
      expect(again.intent.publicId).toBe(first.intent.publicId);
      expect(createIntent({ ...input, applicationFeeAmount: '701' })).rejects.toThrow(
        /different application fee/,
      );
      expect(createIntent(input)).rejects.toThrow(/different application fee/);
    });

    describe('Checkout Sessions', () => {
      const line = (
        connected_account?: string,
        quantity = 1,
        extra: Record<string, unknown> = {},
      ) => ({
        ...(connected_account ? { connected_account } : {}),
        quantity,
        price_data: { currency: 'EUR', unit_amount: '5000', product_data: { name: 'Item' } },
        ...extra,
      });
      const session = (body: Record<string, unknown>) =>
        call('POST', '/v1/checkout_sessions', {
          success_url: 'https://marketplace.example/order',
          ...body,
        });
      const payerOf = (created: { json: Json }) => {
        const secret = decodeURIComponent(String(created.json.url).split('#cs=')[1] ?? '');
        return {
          path: `/v1/checkout_sessions/${String(created.json.id)}/public`,
          headers: { 'X-Peable-Client-Secret': secret },
        };
      };

      test('the platform’s fee rides the session to the direct charge it creates', async () => {
        const { seller } = await platformWithSeller('app_fee_checkout', true);
        calls.length = 0;
        const created = await session({
          connected_account: seller.publicId,
          line_items: [line()],
          payment_intent_data: { application_fee_amount: '600', metadata: { order: 'o_1' } },
        });
        expect(created.status).toBe(201);
        // Nothing reaches the provider until the payer confirms.
        expect(calls.some((entry) => entry.name === 'test:createPayment')).toBe(false);
        const { path, headers } = payerOf(created);
        await call('POST', path, { customer_details: { email: 'payer@example.test' } }, headers);
        const paid = await call('POST', `${path}/confirm`, {}, headers);
        expect(paid.status).toBe(200);
        expect(paid.json.payment_intent).toMatchObject({
          connected_account: seller.publicId,
          application_fee_amount: '600',
          transfer_data: null,
        });
        expect(paid.json.payment_intent).not.toHaveProperty('application_fee_rate_bps');
        expect(providerPayment()).toMatchObject({ applicationFeeAmount: '600' });
        expect(calls.find((entry) => entry.name === 'test:account_scope')?.request).toBe(
          seller.providerAccountId,
        );

        // The provider's events are accepted from the seller's account only.
        const intent = must(
          await findIntentByPublicId(gatewayDb(), String((paid.json.payment_intent as Json).id)),
        );
        const ids = { payment_intent: must(intent.providerObjectId) };
        expect(
          (
            await processProviderEvent(
              await storeEvent('payment_intent.succeeded', ids, 'acct_wrong'),
            )
          ).kind,
        ).toBe('failed');
        expect(
          (
            await processProviderEvent(
              await storeEvent('payment_intent.succeeded', ids, seller.providerAccountId),
            )
          ).kind,
        ).toBe('applied');
      });

      test('a line-level seller is the seller; omitted, the default fee applies', async () => {
        const { seller } = await platformWithSeller('app_fee_checkout_line', true);
        const created = await session({
          line_items: [line(seller.publicId)],
          payment_intent_data: { application_fee_amount: '0' },
        });
        expect(created.status).toBe(201);
        const { path, headers } = payerOf(created);
        await call('POST', path, { customer_details: { email: 'payer@example.test' } }, headers);
        const paid = await call('POST', `${path}/confirm`, {}, headers);
        expect(paid.json.payment_intent).toMatchObject({ application_fee_amount: null });
        const plain = await session({ connected_account: seller.publicId, line_items: [line()] });
        const second = payerOf(plain);
        await call(
          'POST',
          second.path,
          { customer_details: { email: 'p@example.test' } },
          second.headers,
        );
        const defaulted = await call('POST', `${second.path}/confirm`, {}, second.headers);
        // The payer's view carries the amount and never Peable's rate.
        expect(defaulted.json.payment_intent).toMatchObject({ application_fee_amount: '100' });
        expect(defaulted.json.payment_intent).not.toHaveProperty('application_fee_rate_bps');
      });

      test('refuses a fee the order cannot carry, naming the field', async () => {
        const { platform, seller } = await platformWithSeller('app_fee_checkout_bad', true);
        const other = await openSeller(platform.id, 'store_other');
        const field = 'payment_intent_data[application_fee_amount]';
        const over = await session({
          connected_account: seller.publicId,
          line_items: [line()],
          payment_intent_data: { application_fee_amount: '5001' },
        });
        expect(over.status).toBe(400);
        expect(over.json.error?.param).toBe(field);
        const noSeller = await session({
          line_items: [line()],
          payment_intent_data: { application_fee_amount: '100' },
        });
        expect(noSeller.status).toBe(400);
        expect(noSeller.json.error?.param).toBe(field);
        // A FairCoin order (or a FairCoin-only one) has no card charge to take it on.
        const faircoinOrder = await session({
          line_items: [
            {
              quantity: 1,
              price_data: {
                currency: 'FAIR',
                unit_amount: '100000000',
                product_data: { name: 'Item' },
              },
            },
          ],
          payment_intent_data: { application_fee_amount: '100' },
        });
        expect(faircoinOrder.status).toBe(400);
        expect(faircoinOrder.json.error?.param).toBe(field);
        const malformed = await session({
          connected_account: seller.publicId,
          line_items: [line()],
          payment_intent_data: { application_fee_amount: '1.5' },
        });
        expect(malformed.status).toBe(400);
        // A card session still belongs to ONE seller, fee or not.
        const mixed = await session({
          line_items: [line(seller.publicId), line(other.publicId)],
          payment_intent_data: { application_fee_amount: '100' },
        });
        expect(mixed.status).toBe(409);
        expect(mixed.json.error?.param).toBe('line_items');
        const setup = await call('POST', '/v1/checkout_sessions', {
          mode: 'setup',
          currency: 'EUR',
          success_url: 'https://marketplace.example/order',
          payment_intent_data: { application_fee_amount: '100' },
        });
        expect(setup.status).toBe(400);
        expect(calls.some((entry) => entry.name === 'test:createPayment')).toBe(false);
      });

      test('a payer edit that brings the order below the fee is refused; above it, allowed', async () => {
        const { seller } = await platformWithSeller('app_fee_checkout_edit', true);
        const created = await session({
          connected_account: seller.publicId,
          line_items: [
            line(undefined, 2, { adjustable_quantity: { enabled: true, minimum: 1, maximum: 3 } }),
          ],
          payment_intent_data: { application_fee_amount: '8000' },
        });
        expect(created.status).toBe(201);
        const { path, headers } = payerOf(created);
        const items = await call(
          'GET',
          `/v1/checkout_sessions/${String(created.json.id)}/line_items`,
        );
        const lineId = String(((items.json.data as Json[])[0] as Json).id);
        const shrink = await call(
          'POST',
          path,
          { line_items: [{ id: lineId, quantity: 1 }] },
          headers,
        );
        expect(shrink.status).toBe(400);
        expect(shrink.json.error?.code).toBe('parameter_invalid');
        const grow = await call(
          'POST',
          path,
          { line_items: [{ id: lineId, quantity: 3 }] },
          headers,
        );
        expect(grow.status).toBe(200);
      });
    });

    describe('the seller’s direct charge through its whole life', () => {
      test('refunds, application fees, settlement reads and disputes all run on the seller’s account', async () => {
        const { seller } = await platformWithSeller('app_fee_life', true);
        const account = must(seller.providerAccountId);
        const created = await call(
          'POST',
          '/v1/payment_intents',
          card('10000', { connected_account: seller.publicId, application_fee_amount: '1500' }),
        );
        expect(created.status).toBe(201);
        const intent = await succeed(String(created.json.id), '10000', 'ch_direct_life');
        const scoped = () =>
          calls
            .filter((entry) => entry.name === 'test:account_scope')
            .map((entry) => entry.request);

        // A partial refund that asks for the fee back: the provider is told, on
        // the seller's account, and gives the fee back in proportion.
        calls.length = 0;
        const refund = await call('POST', '/v1/refunds', {
          payment_intent: intent.publicId,
          external_ref: 'life_refund_1',
          amount: '4000',
          refund_application_fee: true,
        });
        expect(refund.status).toBe(201);
        expect(calls.find((entry) => entry.name === 'test:refund')?.request).toMatchObject({
          amount: { amount: '4000' },
          refundApplicationFee: true,
        });
        expect(scoped()).toContain(account);
        // Without the flag the fee stays with the platform.
        calls.length = 0;
        const keep = await call('POST', '/v1/refunds', {
          payment_intent: intent.publicId,
          external_ref: 'life_refund_2',
          amount: '1000',
        });
        expect(keep.status).toBe(201);
        expect(calls.find((entry) => entry.name === 'test:refund')?.request).not.toHaveProperty(
          'refundApplicationFee',
        );

        // The provider's fee record, taken from the seller's account: 1500, of
        // which 40% was refunded with the 4000 refund.
        providerFees.set('fee_life_1', {
          providerObjectId: 'fee_life_1',
          amount: '1500',
          currency: 'EUR',
          chargeObjectId: 'ch_direct_life',
          accountObjectId: account,
          refunds: [],
          created: new Date(),
        });
        await processProviderEvent(
          await storeEvent('application_fee.created', { application_fee: 'fee_life_1' }, account),
        );
        must(providerFees.get('fee_life_1')).refunds.push({
          providerObjectId: 'fr_life_1',
          amount: '600',
          currency: 'EUR',
          created: new Date(),
        });
        await processProviderEvent(
          await storeEvent('application_fee.refunded', { application_fee: 'fee_life_1' }, account),
        );
        const fees = await call('GET', `/v1/application_fees?payment_intent=${intent.publicId}`);
        expect(fees.status).toBe(200);
        expect(fees.json.data).toMatchObject([
          {
            amount: '1500',
            amount_refunded: '600',
            account: seller.publicId,
            payment_intent: intent.publicId,
          },
        ]);
        // A fee the provider reports from another account is not this payment's.
        providerFees.set('fee_other_1', {
          providerObjectId: 'fee_other_1',
          amount: '1500',
          currency: 'EUR',
          chargeObjectId: 'ch_direct_life',
          accountObjectId: 'acct_someone_else',
          refunds: [],
          created: new Date(),
        });
        await processProviderEvent(
          await storeEvent('application_fee.created', { application_fee: 'fee_other_1' }, account),
        );
        expect(((await call('GET', '/v1/application_fees')).json.data as unknown[]).length).toBe(1);

        // Settlement reads: the payment's and the refund's, on the seller's account.
        calls.length = 0;
        const settlement = await call('GET', `/v1/payment_intents/${intent.publicId}/settlement`);
        expect(settlement.status).toBe(200);
        expect(settlement.json).toMatchObject({ status: 'available', gross: '10000', fee: '320' });
        expect(calls.find((entry) => entry.name === 'test:getSettlement')?.request).toBe(
          'ch_direct_life',
        );
        expect(scoped()).toEqual([account]);
        calls.length = 0;
        const refundSettlement = await call(
          'GET',
          `/v1/refunds/${String(refund.json.id)}/settlement`,
        );
        expect(refundSettlement.status).toBe(200);
        expect(scoped()).toEqual([account]);

        // A dispute on the charge: only the seller's account's events count, and
        // answering it goes to that account too.
        const dispute = {
          data: {
            object: {
              amount: 10000,
              reason: 'fraudulent',
              status: 'needs_response',
              evidence_details: { due_by: Math.floor(Date.now() / 1000) + 7 * 86_400 },
            },
          },
        };
        const ids = { dispute: 'dp_life_1', payment_intent: must(intent.providerObjectId) };
        expect(
          (
            await processProviderEvent(
              await storeEvent('charge.dispute.created', ids, 'acct_wrong', dispute),
            )
          ).kind,
        ).toBe('failed');
        const opened = await processProviderEvent(
          await storeEvent('charge.dispute.created', ids, account, dispute),
        );
        expect(opened.kind).not.toBe('failed');
        const disputes = await call('GET', `/v1/payment_intents/${intent.publicId}/disputes`);
        expect(disputes.status).toBe(200);
        const disputeId = String(((disputes.json.data as Json[])[0] as Json).id);
        calls.length = 0;
        const withdrawn = await call('GET', `/v1/disputes/${disputeId}/settlement`);
        expect(withdrawn.status).toBe(200);
        expect(withdrawn.json).toMatchObject({ gross: '10000', fee: '1500' });
        expect(scoped()).toEqual([account]);
        calls.length = 0;
        const closed = await call(
          'POST',
          `/v1/disputes/${disputeId}/close`,
          {},
          {
            'Idempotency-Key': 'life-close-1',
          },
        );
        expect(closed.status).toBe(200);
        expect(calls.some((entry) => entry.name === 'test:closeDispute')).toBe(true);
        expect(scoped()).toContain(account);
      });
    });
  });
  describe('direct_charges_ready: the charge-time rule, on the account objects (ADR 0015)', () => {
    type Provider = NonNullable<ReturnType<typeof accountState.get>>;
    const states: {
      readonly name: string;
      readonly provider: Partial<Provider> & { chargesEnabled: boolean };
      readonly ready: boolean;
      readonly blocker: string | null;
      readonly payable: boolean;
    }[] = [
      {
        name: 'charges on, transfers active, payouts on: everything',
        provider: { chargesEnabled: true, payoutsEnabled: true },
        ready: true,
        blocker: null,
        payable: true,
      },
      {
        // The Mercaria case: a direct-charge account asked for `card_payments`
        // only. It never gets transfers or payouts, and it sells.
        name: 'card payments only: no transfers, no payouts',
        provider: {
          chargesEnabled: true,
          payoutsEnabled: false,
          transfers: 'inactive',
        },
        ready: true,
        blocker: null,
        payable: false,
      },
      {
        name: 'an older transfer-only account, not opened for direct charges',
        provider: { chargesEnabled: true, payoutsEnabled: true, directCharges: false },
        ready: false,
        blocker: 'account_not_configured',
        payable: true,
      },
      {
        name: 'card payments still pending (onboarding unfinished)',
        provider: { chargesEnabled: false, payoutsEnabled: false, cardPayments: 'pending' },
        ready: false,
        blocker: 'card_payments_not_active',
        payable: false,
      },
      {
        name: 'card payments declined',
        provider: { chargesEnabled: true, payoutsEnabled: false, cardPayments: 'inactive' },
        ready: false,
        blocker: 'card_payments_not_active',
        payable: false,
      },
      {
        name: 'card payments never requested',
        provider: { chargesEnabled: true, payoutsEnabled: false, cardPayments: null },
        ready: false,
        blocker: 'card_payments_not_active',
        payable: false,
      },
      {
        name: 'capability active but the provider will not let the account charge',
        provider: { chargesEnabled: false, payoutsEnabled: false, cardPayments: 'active' },
        ready: false,
        blocker: 'charges_disabled',
        payable: false,
      },
    ];

    async function seller(platformId: string, ref: string) {
      const created = await call('POST', '/v1/connected_accounts', {
        external_ref: ref,
        country: 'ES',
        business_type: 'individual',
        tos_acceptance: testAcceptance(),
      });
      expect(created.status).toBe(201);
      return must(await findAccountByPublicId(gatewayDb(), platformId, String(created.json.id)));
    }
    const refresh = (publicId: string) =>
      call('POST', `/v1/connected_accounts/${publicId}/refresh`);
    const charge = (publicId: string) =>
      call('POST', '/v1/payment_intents', {
        amount: '5000',
        rail: 'card',
        currency: 'EUR',
        connected_account: publicId,
      });

    test.each(states)(
      'the field and the charge agree: $name',
      async ({ provider, ready, blocker, payable }) => {
        const appId = `app_ready_${next()}`;
        as(appId, 'development', true);
        const platform = await seedMerchant({ oxyAppId: appId });
        const row = await seller(platform.id, `ready_${next()}`);
        accountState.set(must(row.providerAccountId), {
          payoutsEnabled: false,
          interval: 'daily',
          ...provider,
        });
        const refreshed = await refresh(row.publicId);
        expect(refreshed.status).toBe(200);
        expect(refreshed.json).toMatchObject({
          direct_charges_ready: ready,
          direct_charges_blocker: blocker,
          payable,
        });
        // The same fields on a plain read and the seller read as an `account`.
        const read = await call('GET', `/v1/connected_accounts/${row.publicId}`);
        expect(read.json).toMatchObject({
          direct_charges_ready: ready,
          direct_charges_blocker: blocker,
        });
        const asAccount = await call('GET', '/v1/account', undefined, {
          'Peable-Account': row.publicId,
        });
        expect(asAccount.json).toMatchObject({
          direct_charges_ready: ready,
          direct_charges_blocker: blocker,
        });
        // ...and the charge decides the same way.
        const attempt = await charge(row.publicId);
        if (ready) {
          expect(attempt.status).toBe(201);
        } else {
          expect(attempt.status).toBe(409);
          expect(attempt.json.error?.code).toBe('account_not_ready');
        }
      },
    );

    test('a seller that has not accepted the current terms is blocked, and the charge refuses it', async () => {
      as('app_ready_terms', 'development', true);
      const platform = await seedMerchant({ oxyAppId: 'app_ready_terms' });
      const row = await seller(platform.id, 'ready_terms');
      accountState.set(must(row.providerAccountId), {
        chargesEnabled: true,
        payoutsEnabled: false,
        interval: 'daily',
      });
      expect((await refresh(row.publicId)).json.direct_charges_ready).toBe(true);
      await gatewayDb().execute(
        sql`update account_terms_acceptances set terms_version = '2020-01-01.0' where connected_account_id = ${row.id}`,
      );
      const read = await call('GET', `/v1/connected_accounts/${row.publicId}`);
      expect(read.json).toMatchObject({
        direct_charges_ready: false,
        direct_charges_blocker: 'terms_not_accepted',
      });
      const attempt = await charge(row.publicId);
      expect(attempt.status).toBe(409);
      expect(attempt.json.error?.code).toBe('account_not_ready');
    });

    test('a row not read since the column existed says not_synced, and a refresh settles it', async () => {
      as('app_ready_unsynced', 'development', true);
      const platform = await seedMerchant({ oxyAppId: 'app_ready_unsynced' });
      const row = await seller(platform.id, 'ready_unsynced');
      accountState.set(must(row.providerAccountId), {
        chargesEnabled: true,
        payoutsEnabled: false,
        interval: 'daily',
      });
      await refresh(row.publicId);
      // What every existing account looks like right after the deploy.
      await gatewayDb().execute(
        sql`update connected_accounts set direct_charges_configured = null where id = ${row.id}`,
      );
      const before = await call('GET', `/v1/connected_accounts/${row.publicId}`);
      expect(before.json).toMatchObject({
        direct_charges_ready: false,
        direct_charges_blocker: 'not_synced',
      });
      // The charge reads the provider itself, so the account is not held back.
      expect((await charge(row.publicId)).status).toBe(201);
      const after = await refresh(row.publicId);
      expect(after.json).toMatchObject({
        direct_charges_ready: true,
        direct_charges_blocker: null,
      });
    });

    test('a FairCoin-only seller has no card account to charge', async () => {
      as('app_ready_faircoin', 'development', true);
      await seedMerchant({ oxyAppId: 'app_ready_faircoin' });
      const created = await call('POST', '/v1/connected_accounts', {
        external_ref: 'ready_faircoin',
        faircoin: { network: 'testnet', oxy_user_id: 'oxy_user_1' },
      });
      expect(created.status).toBe(201);
      expect(created.json).toMatchObject({
        payable: false,
        direct_charges_ready: false,
        direct_charges_blocker: 'no_card_account',
      });
    });

    test("the merchant's own account carries the same fields", async () => {
      await onboardedMerchant('app_ready_own');
      const own = await call('GET', '/v1/account');
      expect(own.status).toBe(200);
      expect(own.json).toMatchObject({ direct_charges_ready: true, direct_charges_blocker: null });
    });
  });
});

/** The account row, as the card-only shape every money path takes. */
async function asCardAccount(publicId: string, appId: string) {
  const { findAccountForOnboarding } = await import('../../db/accounts/connectedAccountRepository');
  const rows = await gatewayDb().execute(
    sql`select ca.id from connected_accounts ca join merchants m on m.id = ca.merchant_id where ca.public_id = ${publicId} and m.oxy_app_id = ${appId}`,
  );
  const id = rows[0]?.id;
  if (typeof id !== 'string') return null;
  const row = await findAccountForOnboarding(gatewayDb(), id);
  return row?.provider && row.providerAccountId && row.country
    ? (row as typeof row & { provider: 'stripe'; providerAccountId: string; country: string })
    : null;
}
