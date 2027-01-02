<!-- Moved verbatim from AGENTS.md; the rules below are unchanged and binding. -->

# Auth

Backend uses `@oxy.so/core/server`: the one `OxyServer` is `src/oxy.ts`
(`oxy`, with `serviceIdentity: 'when-anonymous'`, `applicationId:
PEABLE_OXY_APPLICATION_ID` and `expectedAudience: PEABLE_SERVICE_AUDIENCE` — the
audience every mount accepts, named at no mount; both constants are
`@peable.to/contracts/vocabulary`'s, the same ones the SDK addresses), and the one end-user auth
middleware is `requireOxyUser` in `lib/http.ts` (in the one error envelope),
which `server.ts` hands every
user-authenticated router (none builds its own). `getRequiredOxyUserId`
to read the caller, `oxy.middleware.service()` / `.requireScope()` for merchant
service tokens (EdDSA plus live authority; canonical own audience, bounded external legacy audience), `oxy.middleware.socket()`
for Socket.IO behind `createOxySocketCors` (the same origins as `createOxyCors`,
on polling and on the WebSocket handshake) — the Oxy socket, and the only one an
identity may connect to; the PAYER socket is a second Socket.IO server on
`PAYER_SOCKET_PATH` (`realtime/socket.ts` `initPayerSocket`) that answers any
origin without credentials, refuses a handshake token and handles only
`subscribe` by client secret, the payer routes' rule (Socket.IO's CORS is per
server, so it cannot be a namespace), plus `createOxyCors` and
`createOxyRateLimit` in `server.ts`. There is no
`requireOxyAuth` call site in this repo. Frontend uses `OxyProvider` and `useOxy`
from `@oxy.so/services` (`app/_layout.tsx`, `src/services/oxy-services.ts`).

The hosted checkout is deliberately **anonymous**: a payer has no Oxy session, so
do not add an Oxy auth requirement to a payer-facing route.

**Payer routes answer any origin, without credentials** (`lib/payerCors.ts`):
every `auth: 'public'` contract plus the four dual-auth reads a payer makes with
a client secret (`PAYER_OPERATIONS`) get `Access-Control-Allow-Origin: *`, an
allow-list without `Authorization`, and no cookies — a merchant's own site runs
Pay with Peable. A request carrying `Authorization` is not a payer's and falls
to the Oxy CORS; every other route keeps it. `payerCors.test.ts` walks every
contract both ways.


**First-party app scopes on the Oxy merchant (ADR 0027 D2/D3, oxy ADR 0076).**
Every first-party product sells on ONE merchant, the Oxy application's
(`OXY_MERCHANT_APPLICATION_ID`, `@peable.to/contracts/vocabulary`), and each app
works on it inside its own app scope. The scope is never a key, header or body
field: it is the verified workload's registry declaration `commerce: {
merchant: 'oxy', app }`, which Oxy's live introspection answers and
`oxy.middleware.service()` puts on `req.serviceApp.commerce` (`@oxy.so/core`
7.94, the backend's pin). `lib/http.ts` is the ONE reader: it accepts it only
from a `first_party` principal naming `oxy` and a slug, else 403
`app_scope_forbidden`. A caller without one resolves exactly as before.

- **Refusal is the default.** `requireAuthenticated` and `resolveMerchant`
  refuse a scoped caller (403 `app_scope_forbidden`). A route reaches a scope
  only by mounting `requireAuthenticatedInAppScope` and resolving with
  `resolveScopedMerchant` (catalog-style routes: `appScope: 'confined'` on the
  `CatalogRoute`, whose core then receives `scope`). `appScopeCoverage.test.ts`
  walks every merchant route: each mounts one of the two gates, every confined
  one is reviewed there with how it confines, and every other one answers a
  scoped request 403. A new route that confines a scope is a new row there.
- **What a scope sees is one predicate per family** (`db/appScope.ts`), ANDed
  into that family's list, search and count, and checked on a retrieve with
  `rowInScope`: products and credit types by their `app` column (set from the
  caller's scope at create, never changed), prices by their product, grants and
  reservations by their credit type, checkout sessions, subscriptions and
  invoices by all their lines' products, the credit ledger by its credit type,
  entitlements by the features attached to the scope's products (a bundle's
  feature included). Outside the scope is an unknown id (404 /
  `resource_missing`), never a distinct refusal.
- **A scope cancels and withdraws its own subscriptions and orders** (DELETE
  `/subscriptions/:id`, `…/withdraw`, `/checkout_sessions/:id/withdraw`), with
  the same predicate as its reads; no other subscription write.
- **A scope refunds its own one-time orders**, in part or in full (POST
  `/refunds`, GET `/refunds/:id`): only the payment of a Checkout Session in the
  scope, else the unknown payment's 404. An `external_ref` that already names
  another payment's refund is a 400, since every scope shares the merchant's
  references. Listing, updating and canceling refunds stay the merchant's.
- **A scope's order takes only coupons limited to its products**
  (`services/checkout/scopedDiscounts.ts`): a checkout whose products are all
  one scope's refuses a merchant-wide coupon, or one naming another scope's
  product, at create (`coupon_not_applicable`) and when the payer types a code
  (`promotion_code_invalid`, the answer an unknown code gets).
- **Customers are shared** (one per Oxy account, ADR 0027 D4): a scope reads
  them and writes none. Connected accounts, payouts, balances, tax and billing
  settings, webhook endpoints (until D8), coupons, features, the catalog review
  and every write a scope does not own are refused.
- **Idempotency keys are per scope**: every scope shares the Oxy merchant, so a
  scoped request stores its key as `app:<scope>:<sha256(key)>`
  (`lib/idempotency.ts`), and one app's retry never replays another's answer.
- **The scope's merchant row keeps the Oxy application's authority**: a scoped
  caller never runs `syncMerchantAuthority` (its owner is not the merchant's).
