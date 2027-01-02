# ADR 0027 — Peable is the payments platform for every Oxy app, the way Stripe is for merchants

- **Status:** accepted (2026-12-18). The owner settled every open decision; they are written into the decisions below and listed in *Owner's decisions*. Implementation follows the migration phases; nothing is built yet.
- **Date:** 2026-12-18.
- **Builds on:** ADR 0009 (Peable holds the provider credentials), 0014 (one wire), 0015 (charge ownership), 0016 (Orbit owns its objects), 0017 (test and live), 0018 (native billing engine, entitlements).
- **Would supersede, in OxyHQ/oxy:** the billing parts of ADR 0033 (subscription credits and product billing) and ADR 0046 (Oxy One catalogue and shared credits, "Oxy's product-access ledger stays the access answer"). Each needs its own superseding ADR in oxy. That is a contract change between Oxy products, so the owner approves it first.
- **Owner's direction (2026-12-18):** "Quiero que Peable (Orbit) sea como Stripe."

## Context

### What exists today (read from `origin/main` of each repository on 2026-12-18)

Peable is already shaped like Stripe below the product line. It has native Products, Prices, Checkout Sessions, Customers, Subscriptions, Invoices, Credit notes, a Customer Portal, Entitlements, Events and Webhook endpoints, generic idempotency, Connect accounts and Peable Tax (ADR 0014, 0016, 0018; `docs/orbit/stripe-parity.md`). What Oxy's own apps sell, however, is still decided, ordered and granted in **oxy-api**. Peable is called only to take the money.

**oxy-api holds product, plan, order and access state** (OxyHQ/oxy, `packages/api/src/`):

- **Plans.**
  - `STANDALONE_PLUS_PRODUCTS` (`packages/contracts/src/products/plus.ts:27`) names Mention Plus and Allo Plus. Each has `mention_plus_monthly|annual` / `allo_plus_monthly|annual` offers, v1, and carries no prices.
  - Oxy One's tiers and benefits are in `packages/contracts/src/products/one.ts`: USD minor units, annual = 12 × monthly − 20 %, benefits such as `mention/plus`, `homiio/plus`, `alia/<tier>` and `alia/monthly_credits`. Annex D of the published Terms is pinned to that file.
- **Catalogue.**
  - The prices live in oxy-infra: `terraform-uswest2/config/mention-plus-catalogue.json`.
  - Terraform writes it to SSM `/oxy/oxy-api/BILLING_PRODUCT_CATALOGUE` (`mention-plus-catalogue.tf`). oxy-api mounts it as a secret file and loads it with `loadProductBillingCatalogue()` (`services/productBillingCatalogue.service.ts:316`).
  - The switches (`purchasesEnabled`, `oxyOnePurchasesEnabled`, `eventsEnabled`, `recoveryEnabled`) and the offer → price map are in SSM `/oxy/oxy-api/OXY_ONE_PEABLE_RUNTIME` (`services/peablePersonalRuntime.service.ts:57`).
  - Peable Products, Prices and Features are created from that file by `scripts/sync-peable-catalogue.ts` (`services/peableCatalogueSync.service.ts`).
- **Orders.**
  - `credit_pack_checkout_intents` (`db/schema/creditPackCheckoutIntents.ts`): EUR only, `state: pending|fulfilled|closed`, `closedReason: unpaid|country_unavailable|country_manual_refund`.
  - `personal_plan_checkout_intents`, which freeze price, offer and immediate-start consent.
  - `mention_boost_checkout_intents` and `mention_plus_withdrawals`.
- **Access.** The product-access ledger (`db/schema/productAccess.ts`):
  - tables `access_products`, `access_offers`, `access_offer_benefits`, `access_subscription_sources`, `access_offer_segments`, `access_grants`;
  - provider evidence in `access_provider_periods|events|refunds`.
  - Grants are written only from Peable evidence that was verified as paid (`recordProductAccessPeriod`, `productAccessPersistence.service.ts:305`). Refunds revoke them; a partial refund is `review_required`.
  - Apps read the ledger through `GET /v1/products/:productId/access/:subject/service-grants` (`routes/productAccess.ts:83`; `OxyServer.productGrantSnapshotForService`).
- **Shared credits.**
  - Oxy One credits: `one_credit_*` tables, with reserve and settle at `/credits/product-allowance|product-operations` (`routes/oneCredits.ts`).
  - `billing_credit_grants`.
- **Routes.**
  - The Peable lane of `routes/billing.ts`: personal plans `:444`; product plans `:495–633`; Mention Boost `:670–728`; credit packs `:733–812`; withdrawals `:871–913`; product subscriptions `:932–1080`.
  - Peable's webhook into oxy: `POST /billing/peable/events` (`routes/peableEvents.ts`).
  - oxy re-reads the named object from Peable and never applies the body. A recovery timer re-reads pending intents.
- **Calling Peable.**
  - `peableForOxyService({ oxy })` with the AWS workload profile `oxy-central-billing` (`services/peableBillingWorkload.service.ts`). That profile attests as the internal application "Oxy" (`e3d486b7-…`), whose Peable merchant is `merch_e78538355d2d3c5be4da912a`.
  - It passes no `actingFor`; a Peable API key is refused.
  - Customers are found by `metadata.oxy_account_id` (`peableBillingCustomer.service.ts`), because Peable's `customers` table has no Oxy column.
- **A second, older lane that calls Stripe directly.**
  - `CREDIT_PACKAGES`, `SUBSCRIPTION_PLANS`, `/checkout/credits`, `/checkout/subscription` and `POST /billing/webhook` (`routes/billing.ts:282–1631`).
  - The account money lane `/billing/accounts/*`, through which Kaana top-ups still call Stripe (oxy ADR 0065).
  - No `STRIPE_SECRET_KEY` is bound in oxy-api's deploy files, so the first group is probably dead. The account lane is out of scope here (see *Not in this ADR*).

**Peable holds the money side.**

- Native objects:
  - catalog: `prod_`, `price_` (with `lookup_key`), `feat_`, `prodft_`;
  - checkout and customers: `cs_`, `cus_`, `pm_`;
  - billing: `sub_`, `in_`, `cn_`, `bpc_`, `bps_`;
  - events and webhooks: `evt_`, `we_`.
- **Merchants.** A merchant is one Oxy application in one environment, keyed by `(oxy_app_id, environment)` (`db/schema/merchants.ts:136`).
- **Mode.** Test and live run in one deployment (ADR 0017).
- **First-party charges.** First-party own sales are platform charges on Oxy's Stripe account, with no application fee (ADR 0015, `payment_intents.platform_own_sale`).
- **Entitlements.**
  - They are boolean features resolved from `trialing|active|past_due` subscriptions, one row per feature (ADR 0018 §12): "Mention Plus through Plus or Oxy One is one entitlement".
  - `entitlements.active_entitlement_summary.updated` is recorded when that set changes.
- **Webhooks out.**
  - Delivery is at-least-once and signed with `Peable-Signature`.
  - Retries run for about three days.
  - A first-party lane carries Peable's workload bearer to Oxy's API (ADR 0014 D4).
- **Missing.**
  - Per-resource payment scopes on third-party credentials: today a credential has only `payments:read|write`.
  - Credit grants.
  - Multi-currency prices (`currency_options`).
  - A link from a customer to an Oxy account.
  - EU withdrawal and immediate-performance consent.
  - `submit_type: subscribe`. `submit_type` is `auto|pay|book|donate`, only in `mode: payment`, and changes only the button label (`packages/checkout/src/components/CheckoutPage.tsx:50`).
- **Orbit.**
  - It can already manage products, prices, features, billing settings and subscriptions (`packages/orbit/app/(orbit)/products/[id].tsx`, `billing.tsx`).
  - Its phase is "paused and excluded from the payment release" (`docs/PEABLE-ROADMAP.md`, delivery order item 4).

### How the three live flows run end to end

| Flow | Path today | Live in production |
|---|---|---|
| **Gemies credit packs** | Gemies web, Settings → Billing → Gemies API `POST /billing/credit-packs/checkout` (stores `credit_pack_orders`) → oxy `POST /billing/credit-packs/gemies/checkout` acting for the buyer (`lib/credit-packs/oxy-orders.ts`) → Peable hosted checkout (`mode: payment`, inline EUR `price_data`) → Stripe. Peable's webhook goes to **oxy**. **Gemies polls** oxy (`sweep.ts`, every 60 s). On `fulfilled` it adds to its own `user_credits.credits_paid` (`orders.ts:75`). Spending reserves first from Oxy One's shared ledger, then from the local balance (`credits-manager.ts:178`). | Yes, since 2026-12-03, EU included. Oxy's merchant had no tax registration then, so orders record 0 VAT (oxy-infra runbook 51). No in-product refund. |
| **Mention Plus** | Shared `PlusScreen` (OxyServices `PlusAPI.bloom`) → oxy `POST /billing/product-plans/mention/checkout` → native Peable subscription checkout on `merch_e785…` (599 USD a month, 5750 USD a year, tax-inclusive) → Peable's webhook goes to oxy → oxy writes `access_grants`. Mention's `hasMentionPlus` calls oxy `/service-grants` on every gated request, uncached (`services/accounts/mentionPlusAccess.ts`). Oxy One includes Plus. | Yes, since 2026-11-06; reopened on 2026-12-02 after a legal hold. Oxy One Personal has been live since 2026-12-03. |
| **Allo Plus** | Same shared screen and ledger read (`services/plus/alloPlusAccess.ts`). The catalogue has no `allo` product, and no Oxy One tier includes it. | The lock is live. Nobody can buy it or hold it. |
| **Homiio** | Homiio+ comes only through Oxy One (`services/productAccess/homiioPlus.ts`). Homiio's own direct-Stripe checkout (`controllers/billingController.ts`; Plus €10, file €5) has no deployed secrets. Standalone Homiio+ and the 4.99 USD file pack are open oxy PRs #2768 and #2770. | Homiio+ through Oxy One only. |

### What is wrong with it

A product decision (a new pack, a price, Allo Plus going on sale) needs an oxy-infra change, SSM, a sync script and an oxy-api deploy. Every app learns of a payment second-hand: Gemies polls, Mention asks oxy on every request, and no app gets a push. Product state lives in two places that have to agree: oxy's access ledger and Peable's subscriptions and entitlements. ADR 0046 (as built) also had to keep the ledger in front of Peable, because Peable's entitlements are flat booleans with no quotas, no credits, no inheritance and no refund fences. A third-party merchant cannot use what Oxy's own apps use, because the important half is in oxy-api.

## Decision

Peable is the one payments platform for every Oxy app and for third parties, and Orbit is its dashboard. An app integrates with Peable the way a merchant integrates with Stripe: products and prices in the dashboard, Checkout Sessions from its server, webhooks back, entitlements and credits read from Peable. **Oxy maps identity only.** It says who a person is, which account pays for whom, and which service is calling for whom. It keeps no product, plan, order, grant or credit state.

### D1 — One integration surface

- Apps integrate through `@peable.to/sdk` on the server and `@peable.to/pay` / hosted checkout in the client, over Peable's `/v1`.
- oxy-api's `/billing/*` Peable lane, `/v1/products/*/access*`, `/credits/product-*` and the matching `oxy.billing.*` and `OxyServer.productGrantSnapshot*` SDK methods are **deleted**, not proxied (*D11*).
- No oxy read-through is kept, because a second answer to "has Plus" is the problem this ADR removes.

### D2 — Oxy's own products sell on ONE first-party merchant; each app is a scope on it

- **The Oxy merchant.** Every first-party product (Oxy One, Mention Plus, Allo Plus, Gemies credits, Homiio+, Homiio files, Mention Boost) is sold by the existing first-party merchant `merch_e785…`, the application "Oxy" (`e3d486b7-…`).
- **Why one merchant.**
  - It has one merchant of record (Oxy, a platform charge under ADR 0015) and one tax registration set.
  - It has one customer per person and one customer portal listing everything the person pays Oxy for.
  - Cross-product grants keep working inside one merchant, as ADR 0018 §12 already does for Mention Plus through Oxy One.
  - One merchant per app would break all of these.
- **What an app scope is.** Each first-party app works on that merchant inside its own **app scope**: the products whose `metadata.oxy_app` (a first-class `products.app` column once built) names the app.
- **What an app may do.** It may:
  - create Checkout Sessions only for prices of its products;
  - read entitlements only for features its products or a bundle grant;
  - spend only its own credit types;
  - receive events only about objects in its scope;
  - read its own part of the credit ledger, and cancel or withdraw its own subscriptions and orders (owner, 2026-12-19);
  - in its checkouts, accept only coupons limited to its own products: a merchant-wide coupon is refused there (owner, 2026-12-19).
- **The Stripe analogue.** This plays the part of Stripe's restricted key, but it is derived from oxy's registry instead of minted as a key (D3). Peable mints no key.
- **Third parties.** A third-party merchant is unchanged: one merchant per application, its own connected account, direct charges and the 2 % application fee (ADR 0015).

### D3 — Authentication: first-party by the registry, third parties by credentials

- **First-party apps hold no Peable key, scope or grant.** This follows Oxy's first-party rule (oxy ADR 0049 and ADR 0066).
  - **Transport.** The app calls `peableForOxyService({ oxy, actingFor })`, as Mention's paid Boost already does (`peableBoostGateway.ts:392`). The transport attests the app's registered workload (oxy ADR 0026).
- **What it may do as itself** (manage its products, register its webhook endpoint, read its scope) is declared in code in oxy's first-party registry (`seedOxyApplicationsSpecs.ts`).
  - The new declaration is `commerce: { merchant: 'oxy', app: '<app>' }`; the name is to be settled in oxy's ADR.
  - Peable resolves the merchant and the app scope from the verified credential and that declaration, via Oxy introspection. It never resolves them from a header.
- **What it does for a person** (open a checkout as them, read their entitlements, reserve their credits) is an `actsForPeople` entry naming Peable.
  - Example: `{ on: PEABLE_APPLICATION_ID, effect: 'write', purpose: 'Buys what you choose in Gemies and spends your credits' }`.
  - It is sent with `actingFor`, checked live by Oxy (`/internal/service-acting-as/verify`) and recorded for the person.
  - The person is never asked; the product switch is the app's own.
- **Operator access to the Oxy merchant in Orbit** comes from application roles declared in code and held by the Oxy organization's owners and admins (oxy ADR 0056). Peable's `services/oxyAccess.ts` already asks Oxy for exactly that. There are no per-person grants.
- **Oxy Console is the one place for applications, API keys and credentials**, as Google Cloud Console is. **Peable stores no API key, application or credential.** It only does payments:
  - a merchant row names the Oxy application it serves (`oxy_app_id`), and every call is verified live against Oxy;
  - Peable never issues, lists, rotates or revokes a key.
- **Third parties.**
  - They authenticate with their Oxy Console application credential, scoped for payments.
  - The payment scopes are defined in Peable's contract vocabulary, and Console grants them on the credential. Today these are `payments:read|write`; finer scopes (checkout, refunds, catalog, billing) are added there as needed. Console issues and manages them.
  - There are no Peable `sk_`, `rk_` or `pk_` keys. If a client-side integration needs a public identifier, Console issues it as the application's public client id, and Peable accepts it only on payer-facing routes.
  - Payer routes stay anonymous (`X-Peable-Client-Secret`).
- **Webhook signing secrets.** `whsec_` secrets (ADR 0014 D4) stay in Peable. They sign Peable's own outbound deliveries so the receiver can verify them, and they give no access to anything.

### D4 — A Peable customer is an Oxy account

- **The column.** `customers.oxy_account` is a first-class, nullable column, unique per `(merchant, livemode)`. It is written only from verified identity:
  - the `actingFor` account;
  - the payer's Oxy session at checkout;
  - never from a request body.
- **Lookup.**
  - `GET /v1/customers?oxy_account=` reads it.
  - `customers.forAccount()` in the SDK is an idempotent get-or-create keyed by the account.
  - Every place that takes `customer` also accepts `oxy_account`.
- **Backfill.** The column is backfilled from today's `metadata.oxy_account_id` on the Oxy merchant.
- **Third parties.** A third-party merchant's customers may carry an Oxy account only when the payer signed in with Oxy at checkout. A guest stays a plain `cus_`.

### D5 — Entitlements live in Peable, and are the access answer

Peable's Entitlements (Stripe's Features, Product features and Active entitlements) are the only answer to "does this person have Homiio+". They grow what ADR 0046 said they lacked:

1. **Values.** A feature may carry a numeric `value` and a `combination` (`max` or `sum`), as `access_offer_benefits.combination` does today. Examples are a storage limit, or seats. Boolean features stay the default.
2. **Sources beyond subscriptions.** A one-time price may grant features for a fixed `duration` (for example a 30-day pass). Subscriptions remain the main source.
3. **Only the paying account benefits.** An entitlement belongs to the customer whose subscription or purchase grants it, which is the Oxy account that paid.
   - Nothing is inherited from a parent account, a family or an organization.
   - Family plans, child accounts and Business seats come later, each as its own plan with its own ADR.
4. **The check.**
   - `GET /v1/entitlements/active_entitlements?oxy_account=…[&lookup_key=…]` answers from `customer_entitlement_summaries`: one indexed read, scoped to the caller's app (D2).
   - Apps cache an answer for at most 60 s, and drop it on `entitlements.active_entitlement_summary.updated` (D8).
   - Paid features fail closed, as `hasMentionPlus` does today.
5. **Fences.** Access follows the subscription's status, written in the same transaction (ADR 0018 decision 1). Any refund that must end a SUBSCRIPTION's access is a withdrawal or cancellation (D9), never a refund on its own. A ONE-TIME purchase has no subscription to cancel: a FULL refund of it ends the features it granted for a time (owner, 2026-12-19); a partial refund ends nothing. That gives oxy's refund and closure fences one rule.

### D6 — Credits live in Peable

"Has N credits" is a Peable balance. The model is Stripe's Billing Credits, extended where inference needs it.

- **Credit types.** Each is a per-app unit (`gemies_credit`, `oxy_one_credit`, `homiio_file`), declared on the merchant and owned by an app scope.
- **Credit grants (`credgr_…`).**
  - Fields: `category: paid|promotional`, `amount`, `credit_type`, `effective_at`, `expires_at`, `priority`, and `source` (an invoice line, a subscription period, or the app).
  - Paid grants are created by Peable from a price's `credit_grant` configuration when its invoice or payment succeeds.
    - A pack price grants once.
    - Oxy One's recurring price grants per period, expiring at period end.
  - Promotional grants (for example Gemies' daily free credits) are created by the app in its scope.
- **Reservations (`crres_…`).** `reserve → settle | release`, with exact amounts (oxy ADR 0009's rule). They are consumed by priority, then by earliest expiry. They carry an app idempotency key. Stripe has no reservations; inference needs them.
- **Reads.** `GET /v1/billing/credit_balance_summary?oxy_account=&credit_type=` and the credit balance transactions list.
- **Refunds.** Refunding a pack voids its unconsumed grant, in the refund's transaction.
- **The way back.** A lost dispute voids like a refund of the disputed amount; a refund that fails or is canceled, a credit note voided and a dispute won bring back exactly what each voided (`credit_grant_voids`), in the transaction that records it.
- **Not granted, not voided.** Free trials and zero-amount periods grant no credits (correct as built); FairCoin orders are refunded by the merchant outside Peable and void no credits (owner decision, 2026-12-19).
- **All credits.** Paid packs, Oxy One's monthly credits and promotional credits such as Gemies' free and daily credits all live here. Apps keep no credit balance of their own.
- **Not money.** Credits cannot be redeemed for money or used outside Oxy, so the non-custody rule is untouched.
- **Legal to-do.** The legal classification of prepaid credits (non-redeemable digital content, and the limited-network exclusion) needs a legal review. That review is tracked as a to-do; it does not block this design.

### D7 — Checkout from the app's server, on Peable's catalog

1. The app's backend resolves the price by `lookup_key` (`gemies_credits_1000`, `mention_plus_monthly`, `homiio_file_1`).
2. It calls `checkout.sessions.create` acting for the person with:
   - the customer, from `oxy_account`;
   - `mode` and `line_items`;
   - `automatic_tax`;
   - `client_reference_id`, set to the app's own order id if it keeps one;
   - `consent_collection.immediate_performance` (D9);
   - an `Idempotency-Key`.
3. It returns the hosted URL or the client secret to its client.

The rest:

- **Shared screen.** OxyServices' shared Plus screen keeps its UI and takes a `startCheckout` from the app instead of calling oxy.
- **`submit_type`.** Peable adds `subscribe` (Stripe's value for `mode: subscription`) and allows `submit_type` in that mode.
- **Completion.** Completion follows the payment, never the return URL (`docs/agent-rules/checkout-sessions-payment-links-branding-and-email.md`).

### D2a — A scope's FairCoin sellers (Connect)

An app scope may be a platform for its own FairCoin sellers, with no card half and no fee (Mention's creator tips, docs/tips.md in OxyHQ/Mention):

- **`connected_accounts.app` is the owner.** A seller a scope opens records the caller's verified scope in `app`, as `products.app` does; a scope lists, reads, refreshes and takes checkouts only for sellers whose `app` is its own, and another owner's seller (another scope's, or one the merchant's own credential made, whatever its `external_ref`) is a 404. Naming a ref that a seller of another owner already holds is a 409, never an adoption.
- **The prefix is only a name.** A scope creates only refs starting `<app>:` (`accountRefPrefix`), so two scopes and the merchant's own credential do not collide on the merchant-wide unique `external_ref`. It proves nothing about ownership.
- **FairCoin only.** A scope's sellers have no card half (`country`/`business_type` are refused), paid straight to the seller's own Peable wallet.
- **No confirmation (owner's decision, 2027-01-02).** A scope's seller names one of the app's own people by Oxy account and is `active` at once: the marketplace confirmation of ADR 0012 D3 does not apply to a first-party app's own people. The app can name only an account, never a key, and the address derives from that account's own public identity key, so the coins can only reach that person's own wallet (`docs/agent-rules/non-custody-is-enforced-in-code-not-by-policy.md`). The app's own setting for the person (Mention's "Accept tips") decides whether it takes a payment for them. A checkout for a seller whose account has published no identity key is refused 409 `faircoin_wallet_missing` (Peable never creates a wallet: the private key lives on the person's devices).
- **Its own seller in a checkout.** A session in a scope may name `connected_account`, only its own seller and only with `payment_method_types: ['faircoin']`; its lines are still `price_data` naming a product of the scope. Any other seller is an unknown account. Coupons stay refused.
- **Its webhooks.** A scope registers its own endpoint (D8, `webhook_endpoints.app`): it is sent only the events whose `account` is a seller the scope opened, and the merchant's own endpoints still hear every event. Webhooks for the rest of D8's object kinds are not built yet.

### D8 — Events and webhooks to apps

- **Endpoints.** Each first-party app registers its own webhook endpoint on the Oxy merchant, under its app scope. An endpoint created by an app scope is delivered only the events whose object is in that scope:
  - checkouts, subscriptions and invoices of its products;
  - `entitlements.active_entitlement_summary.updated` restricted to its features;
  - `billing.credit_grant.*` and balance events of its credit types.
- **Delivery.** It goes through the existing first-party lane (`webhookDeliveryLane`), widened from "Oxy's API URL" to the app's registered service origins from the registry. Each app verifies `Peable-Signature`.
- **Handling.** Apps treat a delivery as a wake-up and re-read the object (the "thin event" practice oxy already follows), deduplicated by `evt_` id.
- **Pushing to clients.** An app pushes the change to its own clients over its own socket. Payer surfaces never poll, and the Gemies sweep and Mention's per-request read go away.

### D9 — Refunds, EU consumer rules, tax

- **Immediate-performance consent.**
  - `consent_collection.immediate_performance: { terms_version }` asks the payer to request immediate start of digital content or service, and to acknowledge the effect on the 14-day right of withdrawal.
  - Peable stores the acceptance (version, time) on the session, the subscription and the payment.
  - Today this lives in oxy's intents (`immediateStartTermsVersion`/`AcceptedAt`).
- **Withdrawal (`POST /v1/subscriptions/:id/withdraw`, and the portal action within the window).**
  - Within 14 days it cancels now.
  - It refunds pro rata when immediate performance was accepted and in full otherwise (the rule in `mentionPlusWithdrawal.service.ts`).
  - It issues the credit note, in one operation with one external ref.
  - It applies to every merchant, Oxy and third parties alike, and to every buyer, inside the EU or not (owner, 2026-12-19: simpler and more favourable; Peable does not tell business from consumer buyers). The merchant sets its terms version, and the refund comes from the account that took the payment. The Terms text generated from the catalog (D11, Annex D) states it.
- **Credit packs.** With immediate performance accepted, the pack is non-withdrawable once delivered. Without it, a withdrawal voids the unconsumed grant and refunds it.
- **Tax.**
  - Peable Tax prices every line, as today.
  - The "refuse EU consumer sales until registered" switch (`euConsumerChargesEnabled`) becomes a merchant tax setting: `unregistered_consumer_sales: { refuse_in: [...] }`, a refuse_in list of ISO countries and `EU`, empty by default (coordinator, 2026-12-19). It is checked before a session is payable, so no auto-refund path is needed.
  - Oxy's missing tax registration is a prerequisite tracked outside this ADR.
- **Support refunds.** Support refunds go through Orbit and follow the same rules.

### D10 — Currencies exactly like Stripe

- **The price.** A Price has one `currency` and `unit_amount`, plus optional `currency_options`, which is Stripe's multi-currency prices. Each entry is `currency → { unit_amount, tax_behavior }`, and amounts stay base-unit strings.
- **Which currency is charged.** The customer is charged in their own currency:
  - Checkout picks the option that matches the payer's location, or the price's own currency when no option matches.
  - The first purchase fixes `customer.currency`.
  - Subscriptions, invoices, renewals and credit notes then stay in that currency, as on Stripe.
- **What disappears.** The code constraints "Plus is USD only" and "packs are EUR only" disappear. Which currencies a product carries is set in the catalog (D11).
- **Homiio's file pack.** It is 4.99 USD (`unit_amount: "499"`, `USD`) with a EUR option. Its EUR amount is set in Orbit under D11's approval.

### D11 — Orbit is where products and prices are managed

- **Source of truth.** Orbit is the catalog's source of truth. The Oxy organization's owners and admins manage the Oxy merchant's catalog there: products, prices with lookup keys and currency options, features, credit types and credit-grant configurations.
- **Second-person approval.**
  - On a merchant whose billing settings require review (the Oxy merchant always does), a change to a price is only a proposal:
    - a new price;
    - a `transfer_lookup_key`;
    - a price's `active` flag;
    - a product's `active` flag and its `default_price` (owner, 2026-12-19: they change what people can buy and at what price);
    - a change to what a product grants.
  - It applies only when a second owner or admin, not the proposer, approves it in Orbit.
  - The proposal, the approval and the applied change are recorded as events.
  - API writes from an app scope cannot change prices.
- **Price changes.** A price never changes what it charges (`docs/agent-rules/the-catalog.md`). A new amount is a new price that takes over the lookup key (`transfer_lookup_key`), so apps change no code and nothing deploys.
- **Selling switch.** Whether something is on sale is the product's and price's `active` flag, not an SSM switch.
- **What is deleted.**
  - The oxy-infra catalogue and runtime files.
  - Their SSM parameters, `mention-plus-catalogue.tf`, `sync-peable-catalogue.ts`.
  - The catalogue loader and runtime in oxy-api.
- **Annex D of the Terms.** Today it is pinned to `one.ts` (`oneAnnexD.test.ts`). Under this ADR it is **generated from Orbit**:
  - The website renders Annex D (tiers, what each includes, prices per currency) from the Oxy merchant's published catalog, read through Peable's public catalog read by lookup key.
  - A catalog change that alters the rendered annex cannot apply on approval alone: the approval names the new Terms version, and the website publishes that version together with the change.
  - A price change for existing subscribers follows the notice period of the Terms before it reaches them.
  - `one.ts` and `oneAnnexD.test.ts` are deleted in phase 6. Their test becomes the website's check that the published annex equals the live catalog.
- **Orbit is reactivated as the payments dashboard.** Roadmap item 4 is unpaused for the Oxy merchant's catalog, customers, subscriptions, refunds, withdrawals and webhooks, and then for every merchant. `docs/PEABLE-ROADMAP.md` is updated when this ADR is accepted.

### What Oxy keeps

- Identity:
  - accounts and organization membership;
  - workload attestation and the first-party registry (now also `commerce` and `actsForPeople: Peable` declarations);
  - Oxy Console: every application, API key, credential and payment scope, for third parties included.
- The account center's UI shell, which shows "my subscriptions" from Peable (portal or SDK).

Everything listed under *Context → oxy-api holds* moves to Peable or is deleted.

### Stripe concepts mapped to Peable

| Stripe | Peable today | Peable target |
|---|---|---|
| Account (merchant) | Merchant per `(oxy_app_id, environment)`; first-party merchants are platform charges | Same. Oxy's apps share the Oxy merchant through app scopes (D2) |
| Secret key / restricted key | Oxy application credential (`payments:read|write`), or first-party workload | No Peable keys. Third parties: Oxy Console credential with payment scopes, issued by Console. First-party: workload plus registry `commerce` and `actsForPeople` (D3) |
| Publishable key | ❌ (provider key inside `client_action`) | No Peable key. If a client needs a public identifier, Console issues it (the application's public client id) |
| Customer | `cus_`, email-keyed, Oxy link only in metadata | `customers.oxy_account`, verified (D4) |
| Product, Price, `lookup_key` | ✅ native (`prod_`, `price_`) | + `products.app`, `currency_options` (Stripe's multi-currency prices), `transfer_lookup_key`, `credit_grant` config, second-person approval |
| Checkout Session | ✅ `payment`, `setup`, `subscription`; `submit_type` `auto|pay|book|donate` (label only) | + `subscribe`, `consent_collection.immediate_performance`, `oxy_account` |
| Subscription, Invoice, Credit note | ✅ native engine (ADR 0018) | + `withdraw` (D9), seats (D5) |
| Customer Portal | ✅ `bpc_`, `bps_` | One portal for everything a person pays Oxy, with withdrawal |
| Entitlements (Features, Product features, Active entitlements, summary event) | ✅ boolean, from subscriptions | + values and combination, durations, app-scoped reads; only the paying account (D5) |
| Billing Credits (credit grants, balance summary) | ❌ | `credgr_`, credit types, reservations, balance (D6) |
| Meters | ✅ `mtr_` | Unchanged; usage-priced products can use them |
| Events, Webhook endpoints | ✅ `evt_`, `we_`, signed, 3-day retries | App-scoped endpoints, first-party lane to app origins (D8) |
| Idempotency keys | ✅ generic, 24 h, replayed (ADR 0014 D3) | Unchanged; apps key by their own order or operation |
| Connect | ✅ connected accounts, account sessions, direct charges | Unchanged; third-party merchants and marketplace sellers |
| Test mode, test clocks | ✅ one deployment (ADR 0017), `clock_` | Unchanged; each app tests against the Oxy merchant's test mode |
| Tax | ✅ Peable Tax, fail-closed | + `unregistered_consumer_sales` (D9) |

## Migration

Throughout the migration, every live subscription is already a native Peable subscription, and every live payment is already a Peable charge, on `merch_e785…`. **No card is re-entered, no subscription is recreated, and no charge moves.** What moves is who decides access and who opens orders.

Each phase follows the same order:

1. Peable answers in **shadow**.
2. A read-only parity report against oxy reaches zero differences.
3. One reader switches.
4. Its old writer stops.
5. The old code is deleted in the next phase.

Until phase 6, oxy keeps consuming Peable's events and writing its ledger, so switching a reader back is a code revert.

### Phase 0 — Peable foundations (no consumer changes)

- Build D2–D11 in Peable:
  - `customers.oxy_account` with backfill;
  - feature values and durations;
  - credit types, grants, reservations and balance;
  - `currency_options`, `customer.currency`, `transfer_lookup_key`;
  - catalog change proposals and second-person approval;
  - `submit_type: subscribe`;
  - immediate-performance consent and `withdraw`;
  - `unregistered_consumer_sales`;
  - app scopes and app-scoped webhook endpoints;
  - the widened first-party lane;
  - Orbit for the Oxy merchant.
- These are contracts, shared-types and SDK majors, approved first (AGENTS.md "Ask first").
- In oxy, as their own reviewed ADR:
  - the registry fields `commerce` and `actsForPeople: Peable`;
  - the payment scopes for third-party credentials, in Console.

### Phase 1 — Shadow and catalog import

- **Catalog.** Peable imports the Oxy catalog into the Oxy merchant: product `app` scopes, lookup keys already in use, features, and credit-grant configuration for Oxy One's monthly credits. The oxy-infra catalogue is frozen by a CI check that refuses edits. From then on Orbit is where the catalog changes.
- **Backfill.** Immediate-start consent from `personal_plan_checkout_intents` is backfilled onto the matching Peable subscriptions and payments, so the withdrawal windows of subscribers who are still inside 14 days stay exact.
- **Parity report**, read-only, daily, for every account with a source:
  - Peable's active entitlements against oxy's `/service-grants`;
  - Peable's computed credit balances (One allowance, plus Gemies' paid, free and daily balances as a dry-run import) against oxy's `one_credit_*` and Gemies' `user_credits`;
  - grants that oxy gives through an ancestor account are listed apart as expected differences, because only the paying account benefits (D5). Any live one is reported to the owner before its reader switches.

### Phase 2 — Gemies credit packs and shared credits

- **Ordering.** Gemies' API creates the Peable Checkout Session itself, as in D7: price `gemies_credits_*`, with the pack's credit grant.
  - `credit_pack_orders` is dropped: the Checkout Session is the order, with `client_reference_id` when Gemies needs its own reference.
  - Phone top-ups for a gemie become a credit type or grant metadata.
- **Balances.**
  - Each account's Gemies balances are imported once: paid credits as a paid grant, free and daily credits as promotional grants with their expiry. The import is idempotent per account, deduplicated against Gemies' `transactions`, and taken at a quiet point. From then on Gemies creates its free and daily credits as promotional grants, and `user_credits` is deleted in the next phase.
  - Oxy One's current allowances are imported as period grants.
  - Reserve and settle switch from oxy `/credits/product-operations` and the local ledger to Peable reservations in one Gemies release.
  - In-flight reservations settle on the ledger that made them: a reservation records its ledger.
- **In-flight orders.** New orders stop going through oxy when Gemies switches. Gemies' sweep keeps polling oxy for orders it already placed, until every one is `fulfilled` or `closed`; each provider session has an `expires_at`.
- **Next phase.** Delete oxy's credit-pack routes, `credit_pack_checkout_intents`, `CREDIT_PACK_SELLERS`, the `oxy:credit-packs` and `oxy:product-credits` areas, and Gemies' `oxy-orders.ts`, `sweep.ts` and `shared-one-credits.ts`.

### Phase 3 — Mention Plus and Oxy One

- **Access.**
  - Live Mention Plus and Oxy One subscriptions stay exactly as they are; Peable's scheduler keeps renewing them.
  - Once parity shows zero differences, `hasMentionPlus` reads Peable's active entitlements (D5) instead of oxy.
- **Checkout and management.**
  - Mention's backend creates checkout sessions.
  - Oxy Accounts (`accounts.oxy.so`, a static client with no backend) sells Oxy One with the person's own session ([ADR 0028](0028-a-person-buys-a-public-price-with-their-own-session.md)): its registry entry declares the `oxy_one` scope with its exact `id`, and Oxy One's prices are public. oxy-api plays no part. The shared Plus screen can use the same route.
  - Withdrawals and Plus ↔ One switches become Peable `withdraw` and subscription plan changes with proration, replacing oxy's credit-note dance.
  - Open `mention_plus_withdrawals` finish under oxy before the cut.
- **Business Boost and paid Boost.** The Business Boost allowance becomes a credit grant on the plan that includes it, held by the paying account (D5). Seats on a Business plan come later. Mention's paid Boost moves from its unset merchant constants to Mention's scope on the Oxy merchant.
- **Pending checkouts.** Pending `personal_plan_checkout_intents` need no drain for access, because the subscription a completed session creates grants through Peable. oxy's recovery timer stops once none is pending.

### Phase 4 — Allo Plus, and every other reader

- **Allo Plus is built directly on the new model.** No one holds it, so nothing migrates.
  - Product `allo` with scope `allo`, prices `allo_plus_monthly|annual` in Orbit, feature `allo_plus`.
  - Allo's `hasAlloPlus` reads Peable.
  - The shared screen takes Allo's `startCheckout`.
- **Other readers.** The remaining readers of oxy's ledger switch to Peable entitlements, each behind its parity line: Homiio (Homiio+ through One), Inbox, Clarity, Noted, and Alia's tier.

### Phase 5 — Homiio+ and the Homiio file pack

- Built only on the new model:
  - standalone `homiio_plus_monthly|annual`, with One including `homiio_plus` so nobody is billed twice (the gap #2768 names);
  - the file pack as credit type `homiio_file` with price `homiio_file_1`, 4.99 USD (`unit_amount: "499"`), plus a EUR option if the owner wants one;
  - Homiio's backend opening sessions and reading entitlements and balance.
- oxy #2768 and #2770 are closed unmerged.
- Homiio's undeployed direct-Stripe checkout (`controllers/billingController.ts`, `services/billing/checkoutPrices.ts`) is deleted.

### Phase 6 — The clean cut

**In oxy**, delete:

- the Peable lane of `routes/billing.ts`, plus `routes/peableEvents.ts`, `routes/productAccess.ts` and `routes/oneCredits.ts`;
- the catalogue and runtime services and `sync-peable-catalogue.ts`;
- the access ledger, intent, withdrawal and credit tables, with a reviewed `post` migration. They are derived state, and the financial record is Peable's invoices, payments and credit notes;
- `STANDALONE_PLUS_PRODUCTS`, `one.ts` and `oneAnnexD.test.ts` (Annex D is generated from Orbit, D11);
- the `product_access_changed` socket hint;
- the `oxy:product-access`, `oxy:credit-packs`, `oxy:product-credits` and `oxy:mention-boost` areas;
- the billing workload `oxy-central-billing`, its IAM role and its SSM configuration;
- the SDK's product-billing methods (a major);
- the legacy direct-Stripe lane (`CREDIT_PACKAGES`, `SUBSCRIPTION_PLANS`, `/billing/webhook`, `billing_subscriptions`), once a read-only Stripe check finds nothing live on it, the way ADR 0018 retired the proxy.

**In Peable:** disable and delete the endpoint `we_be428a01…` into `/billing/peable/events`.

**In oxy-infra:** delete `mention-plus-catalogue.tf`, its configuration files, the SSM parameters `/oxy/oxy-api/BILLING_PRODUCT_CATALOGUE`, `/OXY_ONE_PEABLE_RUNTIME`, `/OXY_ONE_PEABLE_WEBHOOK_SECRET` and `/CENTRAL_BILLING_AWS_CONFIG`, and runbook 51's catalogue sections.

**In the apps:** delete Gemies' legacy Stripe routes in `routes/billing.ts`, after the same read-only check.

Nothing is kept behind a flag or as a frozen copy.

## Consequences

- **Selling something new needs no deploy.** A new pack, a price change or Allo Plus going on sale is an Orbit change plus, at most, one app release. It no longer needs oxy-infra, SSM, a sync script and an oxy-api deploy.
- **One answer to access and credits:** Peable's, in the same transaction as the money.
- **Shared code.** Third-party merchants get the same entitlements, credits, withdrawal and portal that Oxy's apps use.
- **Peable is now access-critical.**
  - A Peable outage makes paid features fail closed in every app, as an oxy outage does today.
  - Peable needs an availability objective and the read path's capacity (one indexed summary read per check, with app caches).
- **New public surface.** Peable's public API grows (credits, catalog approval, multi-currency prices, consent and withdrawal). Every addition follows ADR 0014: one wire, contracts first, SDK majors with their consumers.
- **Oxy's role changes.** Oxy becomes smaller and identity-only for commerce. The registry gains two declaration kinds, which is a contract change between Oxy products.

## Not in this ADR

- **The inference money lane.** This is `/billing/accounts/*`, account balances, auto-recharge, and Kaana top-ups that still call Stripe from oxy (oxy ADR 0014, 0065). It contradicts ADR 0009 ("Peable holds the provider credentials"). The owner scheduled it right after phase 6, in its own ADR, onto the credits of D6.
- **Family plans, child accounts and Business seats.** Each comes later as its own plan and ADR (D5).
- **Mercaria.** It already calls Peable directly as a marketplace (ADR 0015) and is unaffected.

## Owner's decisions (2026-12-18)

1. **O1 — Merchant.** One "Oxy" merchant, with one scope per app (D2).
2. **O2 and O9 — Credits.** All credits move to Peable, Gemies' free and daily credits included (D6). Kaana's top-ups come right after phase 6 (*Not in this ADR*). The legal review of prepaid credits is a to-do, not a blocker.
3. **O3 — Who benefits.** Only the paying account (D5). Family plans, child accounts and seats come later as separate plans.
4. **O4 — Catalog.** Orbit is the catalog's source of truth, with second-person approval for price changes. Annex D is generated from it (D11).
5. **O5 — Currencies.** Exactly like Stripe: a Price in one currency plus `currency_options`, charged in the customer's currency (D10). Homiio's file pack is 4.99 USD with a EUR option.
6. **O6 — Orbit.** Orbit is reactivated as the payments dashboard (D11).
7. **O7 — Withdrawal.** Peable handles EU withdrawal for every merchant, Oxy and third parties alike (D9).
8. **O8 — Keys.** Oxy Console is the centre for applications, API keys and credentials. Peable stores none and only does payments. Third parties use Console credentials scoped for payments. First-party apps use the registry and `actsForPeople`, without keys. A public client identifier, if needed, comes from Console (D3).

## To-dos that do not block the design

- Legal review of prepaid credits (D6).
- Oxy's tax registration for EU consumer sales (D9; oxy-infra runbook 51).
- The EUR amount of Homiio's file pack, and the EUR options of Plus and One, set in Orbit under second-person approval (D10, D11).
