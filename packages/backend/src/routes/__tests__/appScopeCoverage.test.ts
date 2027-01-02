/**
 * Every merchant route either confines a first-party app's scope (ADR 0027
 * D2) or refuses a scoped caller — nothing in between.
 *
 * A caller whose verified commerce declaration names an app scope resolves to
 * the Oxy merchant, where every scope shares one merchant. A route that read
 * that merchant without confining the scope would hand one app another app's
 * products, payouts or settings. So the default is refusal: the merchant
 * route's authentication (`requireAuthenticated`) and `resolveMerchant` refuse
 * a scoped caller with 403 `app_scope_forbidden`, and a route reaches a scope
 * only by mounting `requireAuthenticatedInAppScope` and resolving with
 * `resolveScopedMerchant`.
 *
 * This walks the REAL gateway. It fails on a merchant route that mounts
 * neither gate (it forgot the question), on a confined route not reviewed
 * below with how it confines (it answered it without review), on a stale
 * entry, and — sending a scoped request to every other merchant route — on
 * any that does not answer 403 `app_scope_forbidden`. The isolation itself is
 * proven per family in `appScopes.realdb.test.ts`.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { AddressInfo } from 'node:net';
import type { RequestHandler } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import { createGateway, type Gateway } from '../../server';
import { requireAuthenticated, requireAuthenticatedInAppScope } from '../../lib/http';

/** How each confined route keeps a scoped caller inside its scope. */
const CONFINED: Readonly<Record<string, string>> = {
  'POST /v1/products': 'creates in the caller scope (products.app), never from the body',
  'GET /v1/products': 'lists with productsInScope',
  'GET /v1/products/:id': 'another scope product is a 404',
  'POST /v1/products/:id': 'another scope product is a 404, before the catalog review',
  'DELETE /v1/products/:id': 'another scope product is a 404',
  'GET /v1/products/search': 'searches with productsInScope',
  'POST /v1/prices':
    'only on a product of the scope, granting only its credit types; the catalog review still judges it',
  'GET /v1/prices': 'lists with pricesInScope',
  'GET /v1/prices/:id': 'another scope price is a 404',
  'POST /v1/prices/:id': 'another scope price is a 404, before the catalog review',
  'GET /v1/prices/search': 'searches with pricesInScope',
  'POST /v1/billing/credit_types': 'creates in the caller scope (credit_types.app)',
  'GET /v1/billing/credit_types': 'lists with creditTypesInScope',
  'GET /v1/billing/credit_types/:id': 'another scope credit type is a 404',
  'POST /v1/billing/credit_types/:id': 'another scope credit type is a 404',
  'POST /v1/billing/credit_grants': 'only on a credit type of the scope',
  'GET /v1/billing/credit_grants': 'lists with creditGrantsInScope',
  'GET /v1/billing/credit_grants/:id': 'another scope grant is a 404',
  'POST /v1/billing/credit_grants/:id': 'another scope grant is a 404',
  'POST /v1/billing/credit_grants/:id/expire': 'another scope grant is a 404',
  'POST /v1/billing/credit_grants/:id/void': 'another scope grant is a 404',
  'GET /v1/billing/credit_balance_summary': 'only the scope credit types',
  'GET /v1/billing/credit_balance_transactions':
    'lists with creditBalanceTransactionsInScope (its credit types)',
  'GET /v1/billing/credit_balance_transactions/:id':
    'a ledger row of another scope credit type is a 404',
  'POST /v1/billing/credit_reservations': 'only on a credit type of the scope',
  'GET /v1/billing/credit_reservations': 'lists with creditReservationsInScope',
  'GET /v1/billing/credit_reservations/:id': 'another scope reservation is a 404',
  'POST /v1/billing/credit_reservations/:id/settle': 'another scope reservation is a 404',
  'POST /v1/billing/credit_reservations/:id/extend': 'another scope reservation is a 404',
  'POST /v1/billing/credit_reservations/:id/release': 'another scope reservation is a 404',
  'POST /v1/checkout_sessions':
    'every line a price or price_data product of the scope; no product_data or coupon; the only seller is its own, FairCoin only',
  'POST /v1/connected_accounts':
    'FairCoin only, named under the scope prefix and recorded as its own (connected_accounts.app); never a card half',
  'GET /v1/connected_accounts': 'lists only the sellers the scope opened (connected_accounts.app)',
  'GET /v1/connected_accounts/by_ref/:externalRef': 'a seller the scope did not open is a 404',
  'GET /v1/connected_accounts/:accountId': 'a seller the scope did not open is a 404',
  'POST /v1/connected_accounts/:accountId/refresh': 'a seller the scope did not open is a 404',
  'POST /v1/connected_accounts/:accountId/account_links':
    'a seller the scope did not open is a 404',
  'GET /v1/faircoin_wallets/:oxyUserId':
    'public state of an Oxy account (ready or missing), no key; a scope only',
  'GET /v1/faircoin_wallets/receive_key': 'only the account the request acts for; a scope only',
  'POST /v1/faircoin_wallets/receive_key':
    'registers only the public key of the account the request acts for, proven by signature; a scope only',
  'POST /v1/webhook_endpoints':
    'recorded under the scope (webhook_endpoints.app); sent only the events of its own sellers',
  'GET /v1/webhook_endpoints': 'lists only the endpoints of the scope',
  'GET /v1/webhook_endpoints/:id': 'an endpoint of another scope is a 404',
  'POST /v1/webhook_endpoints/:id': 'an endpoint of another scope is a 404',
  'DELETE /v1/webhook_endpoints/:id': 'an endpoint of another scope is a 404',
  'POST /v1/webhook_endpoints/:id/roll_secret': 'an endpoint of another scope is a 404',
  'POST /v1/webhook_endpoints/:id/test': 'an endpoint of another scope is a 404',
  'GET /v1/checkout_sessions/:id': 'a session with a line outside the scope is a 404',
  'POST /v1/checkout_sessions/:id/expire': 'a session with a line outside the scope is a 404',
  'POST /v1/checkout_sessions/:id/withdraw': 'a session with a line outside the scope is a 404',
  'POST /v1/refunds': 'only the payment of a session in the scope; another is a 404',
  'GET /v1/refunds/:id': 'the refund of a payment outside the scope is a 404',
  'GET /v1/entitlements/active_entitlements':
    'only features attached to a product of the scope (featuresInScope)',
  'GET /v1/customers': 'shared on the merchant (ADR 0027 D4): read-only',
  'GET /v1/customers/:id': 'shared on the merchant (ADR 0027 D4): read-only',
  'GET /v1/customers/search': 'shared on the merchant (ADR 0027 D4): read-only',
  'GET /v1/subscriptions': 'lists with subscriptionsInScope',
  'GET /v1/subscriptions/:id': 'a subscription with an item outside the scope is a 404',
  'DELETE /v1/subscriptions/:id': 'a subscription with an item outside the scope is a 404',
  'POST /v1/subscriptions/:id/withdraw': 'a subscription with an item outside the scope is a 404',
  'GET /v1/subscriptions/search': 'searches with subscriptionsInScope',
  'GET /v1/invoices': 'lists with invoicesInScope',
  'GET /v1/invoices/:id': 'an invoice with a priced line outside the scope is a 404',
  'GET /v1/invoices/search': 'searches with invoicesInScope',
};

/**
 * Merchant routes that mount neither gate, and why a scoped caller is still
 * refused: each resolves a SERVICE caller with `resolveMerchant`, which
 * refuses a scope, and answers a payer by client secret with no merchant
 * credential at all.
 */
const DUAL_AUTH: readonly string[] = [
  'GET /v1/payment_intents/:id',
  'POST /v1/payment_intents/:id/client_action',
  'GET /v1/setup_intents/:id',
  'POST /v1/setup_intents/:id/client_action',
];

interface RouteLayer {
  route?: {
    path: string;
    methods: Record<string, boolean>;
    stack: { handle: unknown }[];
  };
  handle?: { stack?: RouteLayer[] };
}

interface MountedRoute {
  readonly name: string;
  readonly method: string;
  readonly path: string;
  readonly handlers: unknown[];
}

function routesOf(stack: readonly RouteLayer[]): MountedRoute[] {
  const found: MountedRoute[] = [];
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        const upper = method.toUpperCase();
        found.push({
          name: `${upper} ${layer.route.path}`,
          method: upper,
          path: layer.route.path,
          handlers: layer.route.stack.map((entry) => entry.handle),
        });
      }
    } else if (layer.handle?.stack) {
      found.push(...routesOf(layer.handle.stack));
    }
  }
  return found;
}

/** A verified first-party workload in the `gemies` scope, as `@oxy.so/core` hands it over. */
const scopedCaller: RequestHandler = (req, _res, next) => {
  (req as OxyAuthRequest).serviceApp = {
    appId: 'app_gemies',
    appName: 'Gemies',
    credentialId: 'c',
    ownerAccountId: 'owner',
    environment: 'development',
    tier: 'internal',
    authority: 'first_party',
    commerce: { merchant: 'oxy', app: 'gemies' },
  };
  next();
};
const optionalServiceAuth: RequestHandler = (req, res, next) => scopedCaller(req, res, next);

let gateway: Gateway | undefined;
let merchantRoutes: MountedRoute[] = [];
let baseUrl = '';

beforeAll(() => {
  gateway = createGateway({ requireMerchant: scopedCaller, optionalServiceAuth });
  gateway.httpServer.listen(0);
  baseUrl = `http://127.0.0.1:${(gateway.httpServer.address() as AddressInfo).port}`;
  const router = (gateway.app as unknown as { _router: { stack: RouteLayer[] } })._router;
  merchantRoutes = routesOf(router.stack).filter(
    ({ path, handlers }) =>
      path.startsWith('/v1/') &&
      (handlers.includes(scopedCaller) || handlers.includes(optionalServiceAuth)),
  );
});

afterAll(() => {
  gateway?.io.close();
  gateway?.httpServer.close();
});

test('every merchant route either confines an app scope, reviewed here, or refuses it', () => {
  // Vacuity floor: a walk that found nothing would pass every assertion.
  expect(merchantRoutes.length).toBeGreaterThanOrEqual(300);
  const problems: string[] = [];
  const staleConfined = new Set(Object.keys(CONFINED));
  const staleDualAuth = new Set(DUAL_AUTH);
  for (const { name, handlers } of merchantRoutes) {
    const refuses = handlers.includes(requireAuthenticated);
    const confines = handlers.includes(requireAuthenticatedInAppScope);
    if (refuses && confines) problems.push(`${name} mounts both gates`);
    else if (confines) {
      if (name in CONFINED) staleConfined.delete(name);
      else problems.push(`${name} confines an app scope without review here`);
    } else if (refuses) {
      if (name in CONFINED) problems.push(`${name} is reviewed as confined but refuses`);
    } else if (staleDualAuth.has(name)) staleDualAuth.delete(name);
    else problems.push(`${name} mounts neither gate`);
  }
  expect(problems).toEqual([]);
  expect([...staleConfined]).toEqual([]);
  expect([...staleDualAuth]).toEqual([]);
});

test('every merchant route that does not confine a scope answers a scoped caller 403 app_scope_forbidden', async () => {
  const refusing = merchantRoutes.filter(({ name }) => !(name in CONFINED));
  expect(refusing.length).toBeGreaterThanOrEqual(250);
  const answered: string[] = [];
  for (const { name, method, path } of refusing) {
    const url = `${baseUrl}${path.replace(/:[A-Za-z_]+/g, 'x_scope_probe')}`;
    const response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(method === 'GET' ? {} : { body: '{}' }),
    });
    const body = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; type?: string };
    };
    if (
      response.status !== 403 ||
      body.error?.code !== 'app_scope_forbidden' ||
      body.error.type !== 'permission_error'
    ) {
      answered.push(`${name} → ${response.status} ${body.error?.code ?? ''}`);
    }
  }
  expect(answered).toEqual([]);
});
