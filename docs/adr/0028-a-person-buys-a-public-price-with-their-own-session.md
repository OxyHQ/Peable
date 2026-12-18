# ADR 0028 — A person buys a public price with their own Oxy session

- **Status:** accepted (2026-12-19, decided by the coordinator for the owner; option (c) of the phase 3 question). Design only: nothing is built yet. It is built in phase 3 of ADR 0027, before Oxy One moves.
- **Date:** 2026-12-19.
- **Builds on:** ADR 0027 (D2 app scopes, D3 authentication, D4 customer = Oxy account, D7 checkout, D9 consent, D10 currencies), ADR 0014 (wire, idempotency), ADR 0018 (entitlements).
- **Related, in OxyHQ/oxy:** ADR 0076 (`commerce` declarations; Oxy keeps identity only) and ADR 0066 (first-party services act for people).

## Context

ADR 0027 D7 has an app's **server** create Checkout Sessions, acting for the person. Some first-party apps have no server of their own. Oxy Accounts (`accounts.oxy.so`), where people manage their Oxy subscription and buy Oxy One, is a static web client on Cloudflare Pages. Under ADR 0076 Oxy keeps identity only, so oxy-api must not become Oxy One's seller just because Accounts has no backend.

Stripe solves the same problem for merchants without a server: a **Pricing Table** or a **Payment Link** lets a browser start a Checkout for a price the merchant published, and Stripe computes the order from the price alone. Peable already has Payment Links (`link_…`). What a signed-in Oxy person needs is the same thing, with their verified Oxy account as the customer.

## Decision

### D1 — Public prices

A price can be marked **public** (`public: true`, a Peable extension, default `false`). A public price may be bought by a person with their own Oxy session. Everything else is unchanged: a non-public price can still be sold by an app's server (ADR 0027 D7) or by a Payment Link.

- Only a price on the Oxy merchant whose product belongs to an app scope (`products.app`, ADR 0027 D2) can be public. A third-party merchant's prices cannot, until Console issues public client identifiers (ADR 0027 O8) and a later ADR extends this.
- Marking a price public, or unmarking it, is a catalog change. On a review-required merchant it needs the second person's approval (ADR 0027 D11), because it changes what people can buy.
- The price must be `active`. Archiving it ends session purchases at once.

### D2 — The route

`POST /v1/session_checkouts` (`auth: user`, the person's Oxy bearer, verified live by Oxy like every user route). The client sends only:

- `price`: a `price_…` or a `lookup_key`;
- `quantity`: optional, default 1, and only within the price's adjustable-quantity bounds;
- `success_url` and `cancel_url`: optional;
- `locale`: optional;
- the `Idempotency-Key` header, which is **required** on this route.

The answer is the Checkout Session's `id`, `url` and `client_secret`: what the hosted or embedded checkout needs, nothing more. The payer flow after that is today's hosted checkout (anonymous payer routes, `X-Peable-Client-Secret`).

### D3 — Peable decides everything else, server-side

- **Scope.** The scope is the price's product's app scope. The session's client application is not trusted to name a scope.
- **Customer.** The customer is the person's Oxy account: the session's account, through `customers.oxy_account` (ADR 0027 D4), found or created idempotently.
  - A person may buy for an organization account they are acting as only if Oxy says they may manage its billing (`accountAccessFor`, the same check as the dashboard).
  - Without that, the purchase is for their own account.
- **Mode.** The mode follows the price: one-time → `payment`, recurring → `subscription`. `submit_type` is `auto`.
- **Amount and currency.**
  - Both come from the price, never from the client.
  - The currency is the customer's `currency` when they already have one, then the option matching the payer's country (`CF-IPCountry`, used and not stored), then the price's own currency (ADR 0027 D10).
- **Tax and consent.** `automatic_tax` follows the merchant's tax settings. The immediate-performance consent (ADR 0027 D9) follows the product's settings, so EU withdrawal rules hold exactly as for a server-created session.
- **Return URLs.** `success_url` and `cancel_url` must be on a web origin the scope's application registered in oxy's first-party registry (`webOrigins`), read through Oxy. Anything else is a 400 (no open redirect). Without them, the hosted confirmation page is used.
- **Metadata.** The session's metadata records `purchase_channel: session` and the scope, for support and reporting.

### D4 — No duplicate purchases

- **Already entitled.** A recurring public price is refused with 409 `already_entitled` when the customer already holds every feature it grants: for example, Mention Plus while Oxy One is active (ADR 0018 §12). This stops anyone being billed twice for the same access.
- **One open checkout.** A customer has at most one open session per price. A second request with a different idempotency key returns that open session instead of creating another, until it expires or completes. This is the rule oxy-api applies today ("at most one pending checkout per subject").
- **Retries.** The `Idempotency-Key` is scoped to the merchant, the person and the key (ADR 0014 D3). A retry replays the same answer.

### D5 — Rate limits

The route is reachable by any signed-in person, so it is limited before any write:

- per Oxy account: 10 per minute and 60 per day;
- per network: through `hashedIpKey`, never storing an IP (oxy's no-IP rule).

A refusal is 429 with `Retry-After`. Both limits are code constants, not configuration.

### D6 — What the client reads back

A static client cannot receive webhooks. It reads the person's own state with the same session:

- `GET /v1/session_checkouts/:id`: status only.
- `GET /v1/me/active_entitlements?scope=`: the person's active entitlements within one scope, with feature lookup keys only.

Both are `auth: user` and only ever show the session's own account. The app's server, if it has one, still gets webhooks (ADR 0027 D8). Completion follows the payment, never the return URL.

### D7 — First-party rule

The person is buying, explicitly, with their own session. No scope, consent or grant is asked of them, and no Oxy service acts for them. No application holds a key for this route; Peable mints none (ADR 0027 D3). The route accepts user sessions only, never service credentials, so a server keeps using ADR 0027 D7.

## Consequences

- **Oxy Accounts sells Oxy One without a backend.** Its registry entry declares `commerce: { merchant: 'oxy', app: 'oxy_one' }` with its exact `id` (ADR 0076). Oxy One's prices are public in the `oxy_one` scope. oxy-api plays no part.
- **Any static web client of a first-party app can sell its public prices the same way:** the shared Plus screen in OxyServices included, so Mention, Allo and Homiio need no server code to start a purchase.
- **New public surface:** `public` on Price, `POST /v1/session_checkouts`, its status read, and `GET /v1/me/active_entitlements`. Each follows ADR 0014: contracts first, SDK major with its consumers.
- **Anyone signed in can start a checkout.** That is acceptable because they can only ever buy a published price for themselves, at its server-side amount. D4 and D5 bound repetition.

## Not in this ADR

- Third-party merchants' public prices, which need Console-issued public client identifiers (ADR 0027 O8).
- Pricing-table rendering (a Bloom component listing a scope's public prices). It belongs to the apps' UI work in phase 3, built on the catalog read.
