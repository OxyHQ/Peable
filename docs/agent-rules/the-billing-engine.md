<!-- Moved verbatim from AGENTS.md; the rules below are unchanged and binding. -->

# The billing engine (ADR 0018)

Native subscriptions, invoices, credit notes, customer balances, test clocks,
dunning settings, meters, entitlements and the customer portal
(`services/billingEngine/*`, routes in `routes/billingEngine/*`, mounted on the
API and the dashboard from one list). It is Orbit's only recurring billing:
the Stripe-Billing proxy (`/v1/billing/*` beyond meters, `services/billing/*`,
the FX-quoted FairCoin rail, signed tax quotes and invoice authorities) was
retired at the root with nothing to migrate (ADR 0018 "as built"); never
rebuild a provider-billed subscription beside it. Invariants:

- **Every status change is `transitionSubscription` / `transitionInvoice`**
  (`transitions.ts`): state machine, CAS on the status read, event and
  entitlement refresh in the caller's transaction. Never write `status` any
  other way.
- **An invoice moves WITH its payment**: `transitionIntent` calls
  `onInvoicePaymentTransition` in the intent's transaction. Link a card intent
  to its invoice BEFORE confirming it (`collect.ts`), or the hook misses it.
- **Tax is computed before finalize and fails closed** (`invoiceTax.ts`); a
  subscription's first invoice is priced and taxed before any row is written.
  Never finalize at zero because a calculation failed.
- **Never `new Date()` in the engine**: `engineNow(db, testClockId)` is the
  customer's clock (a test clock's frozen time in test mode).
- **FairCoin is never debited**: FAIR subscriptions and invoices are
  `send_invoice` (CHECKed) and paid by the payer on the hosted invoice page.
  Every fiat invoice offers FairCoin too (`payerIntentForInvoice(invoice,
  method)`, quoted; `amount_paid` is the quote's fiat amount), and a fiat
  subscription whose FIRST invoice was paid in FairCoin becomes `send_invoice`
  (`invoiceFaircoinSubscription`) — the payer pays each period.
- **Entitlements are the access answer**: features attached to products,
  active while a granting product is on a `trialing`/`active`/`past_due`
  subscription — Mention Plus through Plus OR Oxy One is one entitlement.
- **A price is read in the subscription's, invoice's or quote's own currency**
  (ADR 0027 D10): `loadCatalog(db, ids, currency)` and `pricesInCurrency` give
  each price as it charges in that currency — its own amount or its
  `currency_options` entry — and leave a price without it in its own currency,
  so the one-currency checks refuse it by name. Never read a price's
  `unit_amount` for a subscription or invoice any other way. A subscription's
  currency is `currency`, else the customer's, else the first item's own; an
  invoice item of a price is in the customer's currency.
- Amounts only from `services/catalog/pricing.ts` + `invoiceMath.ts`; proration
  from `periods.ts`. Mail only through Orbit's email outbox (`services/email`,
  owed in the change's transaction; `invoice.sent` only once the relay took it).
  Checkout's `mode: 'subscription'` is the engine's (`checkoutFulfiller.ts`).
- **Quotes (`qt_…`) are the engine's too** (`services/billingEngine/quotes.ts`):
  `transitionQuote` is their one status writer (CAS + `quote.*` event); only a
  draft is edited; a line is `itemPeriodAmount`, the discount `discountsFor`,
  and finalize taxes them with `prepareInvoice` — failing closed, the quote
  stays a draft. Accepting LOCKS the quote first and moves it to `accepted` in
  the transaction that creates its invoice (one-time lines, `quote_accept`) or
  its subscription (`createSubscription`'s internal `inTransaction` hook; the
  one-time lines ride the first invoice as `addInvoiceItems`), so a second
  accept writes nothing. The discount is validated on the draft and redeemed
  only at acceptance; open quotes expire in the scheduler's pass on the
  customer's clock; numbers are one upsert (`claimQuoteNumber`).

## Opt-in finalization approvals (ADR 0025)

`GET /v1/invoices/:id?include_finalization_revision=true` alone adds
`finalization_revision`. Rendering, expansions and revision share one consistent
read. Ordinary responses/events never include this field. A conditional finalize
passes `expected_finalization_revision`; it must capture and price those same
inputs, then revalidate inside the final financial transaction before numbering,
balance application, transition or email outbox. A conflict is 409, with no
implicit stale-approval retry. Tax preparation can leave neutral evidence and
calculation records; it must not issue or collect an invoice. Never hold a
numbering lock across a tax-provider request. Invoice-line writers must recheck
`draft` after taking the invoice lock, including when they waited for finalize.

The opt-in revision retrieve includes `accepted_finalization_revision`, written
atomically only by conditional finalization. Use it to reconcile a lost response;
never infer an accepted fiscal revision from an equal invoice total. Legacy
finalizations retain null, and ordinary wire surfaces omit the proof.

## Billing credits (ADR 0027 D6)

Stripe's Billing Credits with the unit made the merchant's own
(`services/billingEngine/credits.ts`, routes in `routes/billingEngine/credits.ts`).
A credit type (`crtyp_…`) is an app unit such as `gemies_credit`, its
`lookup_key` unique per merchant and never reused; a credit grant (`credgr_…`)
gives a customer `amount` units of one type.

- **Credits are never money.** They cannot be redeemed, refunded as cash or
  spent outside the merchant's apps. No credit code creates a payment, charge,
  transfer, money-ledger entry or FairCoin address, and no money code reads a
  credit. Keep it that way: a refund that must take credits back voids the
  grant in the refund's transaction (later slice), it never pays credits out.
- **An amount is a whole number of the type's units**, a base-unit string
  handled as `bigint` or `numeric`, never a float. A grant's `amount` never
  changes; only `expires_at`, `voided_at` and `metadata` do.
- **The balance is one formula**: Σ `amount` over the LIVE grants — effective
  (`effective_at <= now`), not lapsed (`expires_at` null or after now), not
  voided — less what was spent from them, where `now` is `engineNow` on the
  customer's clock. Priorities order spending and never change a sum. Spending
  (reservations, the next slice) is recorded against specific grants, so a
  grant that lapses takes only its unspent remainder with it.
- **Every grant write records its event in its own transaction**
  (`billing.credit_grant.created|updated`, the latter with
  `previous_attributes`, none when nothing moved), under the grant's row lock.
  A voided or lapsed grant's expiry never moves again (it would bring credits
  back); its metadata still may. Credit types record no event (Stripe has none).
