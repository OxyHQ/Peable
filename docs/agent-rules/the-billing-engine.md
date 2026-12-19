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
  ADR 0027 D5 (`services/billingEngine/entitlements.ts`):
  - **Values.** A feature is `boolean` (value `null`) or `quantity` with
    `combination: max | sum`; both are fixed at creation (the update contract
    has no such field: changing either would silently change everyone's
    access). A quantity feature's attachment carries `value` (a whole number
    as a string, never a float; required for `quantity`, refused for
    `boolean`, checked by the service because a CHECK cannot read the
    feature). The entitlement's value combines the customer's sources: `max`
    takes the largest and IGNORES quantity (two storage plans are not double
    the storage); `sum` adds each source's value TIMES its subscription
    item's or purchased line's quantity (seats). One SQL formula
    (`activeFeatureValuesForCustomer`), `numeric`, exact.
  - **Time-boxed grants.** An attachment's `duration` (at most three years)
    makes a paid ONE-TIME price of the product grant the feature from the
    paid time for that long (`entitlement_grants`, one per source line and
    feature, `ON CONFLICT DO NOTHING`: a completion applied twice grants
    once). Sources: a payment-mode Checkout Session once `paid` or
    `no_payment_required` with a customer (`completion.ts`), and a paid
    invoice's lines of one-time prices (`transitionInvoice` → `paid`).
    `null` duration means only while subscribed; a subscription to the same
    product grants while active either way, and the duration is never
    multiplied by quantity. Detaching keeps grants already paid for.
  - **A full refund ends the purchase's grants** in the refund's transaction
    (`emitRefundEvents` when the charge is fully refunded →
    `endEntitlementGrantsPaidBy`, which finds the session or invoice the
    payment paid); a partial refund ends nothing; an ended grant never comes
    back.
  - **Time moves the answer on the customer's clock** (`engineNow`): reads
    compute live grants at the customer's now, and
    `customer_entitlement_summaries.next_action_at` (the earliest grant end)
    is claimed by the scheduler's pass (`refreshDueEntitlementSummaries`, no
    job table), so a test clock advancing through an expiry records the
    summary event. Every refresh stores `next_action_at`; the event is
    recorded only when a feature came or went or a quantity value moved
    (`feature_values`).
  - **Only the paying account benefits**: every source is the customer's own
    subscription or purchase; nothing is inherited from a parent account,
    family or organization, and seats are only the summed quantity bought.
  - **The read** (`GET /v1/entitlements/active_entitlements`) takes
    `customer` or `oxy_account` (an account with no customer holds nothing:
    an empty list, never 404) and an optional `lookup_key`.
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

## The EU right of withdrawal (ADR 0027 D9)

Peable carries out the 14-day right of withdrawal for every merchant's sales
(`services/billingEngine/withdrawals.ts`; Stripe has none). Every sale is
treated as a consumer's — Peable cannot tell a business apart — an over-grant,
never an under-grant.

- **One transaction, one reference.** `POST /v1/subscriptions/:id/withdraw`
  (and the portal's Withdraw) locks the subscription and, in ONE transaction,
  cancels it now (`cancelSubscriptionIn`: no proration, no final invoice),
  issues the credit note on its first paid invoice (`issueCreditNoteIn`, which
  reverses the invoice's tax), reserves the refund (`reserveRefundIn`, its
  `external_ref` the withdrawal's `wdr_…`) and writes the `withdrawals` row,
  every event with it. The provider half runs after the commit through
  `createRefund`, which finds that row and resumes it: a repeated withdraw
  answers the same withdrawal and can never move the money twice. A provider
  that cannot be reached leaves the refund `pending` and the withdrawal
  answered; the refund retrier (`services/refunds/refundRetrier.ts`, see the
  card rail's rules) sends it under the same key, so the withdrawal completes
  by itself. Never refund a withdrawal through `createCreditNote` (its refund
  is a separate operation that voids the note when the refund was never
  reserved).
- **The window** runs from the first paid period invoice's later of
  `period_start` and `paid_at`, on the customer's clock (`engineNow`), for
  14 days; after it, 409 `withdrawal_window_closed` and nothing changes.
- **The refund** is that invoice's `amount_paid` less the time served,
  `paid − round_half_up(paid × elapsed / period)` in `bigint`, ONLY when the
  payer asked for immediate performance (`immediate_performance_consents`);
  without it, all of it. Whatever already went back on the payment counts
  toward it. This is oxy's Mention Plus rule; keep the rounding.
- **A one-time purchase** (`POST /v1/checkout_sessions/:id/withdraw`, a paid
  `payment`-mode session within 14 days of completion) refunds the payment in
  full and reverses the session's tax transaction, in one transaction; with
  immediate performance accepted it is 409 `withdrawal_waived`. Voiding the
  credits a pack granted belongs to the credits slice.
- **Card only.** Peable never holds FairCoin: a FairCoin-paid period or
  purchase is 409 `withdrawal_refund_unavailable` (the merchant refunds from
  its own wallet and records it with a credit note, `out_of_band_amount`).
- **The portal offers it with every configuration** (`withdrawable_until`):
  it is the customer's right, not a merchant feature.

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
  grant in the refund's transaction (`paidCredits.ts`), it never pays credits
  out, and the money code only CALLS the credit hooks (below).
- **An amount is a whole number of the type's units**, a base-unit string
  handled as `bigint` or `numeric`, never a float. A grant's `amount` never
  changes; only `expires_at`, `voided_at`, `amount_voided` (what refunds,
  credit notes and lost disputes took back, the sum of its `credit_grant_voids`
  rows) and `metadata` do.
- **The balance is one formula** over the LIVE grants — effective
  (`effective_at <= now`), not lapsed (`expires_at` null or after now), not
  voided — where `now` is `engineNow` on the customer's clock:
  `ledger_balance` = Σ (`amount` − `amount_voided` − settled from it),
  `available_balance` = that less what is held on it (`liveCreditBalances`;
  a spend's remainder, `spendableGrants`, subtracts `amount_voided` too). Priorities order
  spending and never change a sum. Spending is recorded against specific
  grants (`credit_balance_transactions`), so a grant that lapses takes only its
  unspent remainder with it.
- **Every grant write records its event in its own transaction**
  (`billing.credit_grant.created|updated`, the latter with
  `previous_attributes`, none when nothing moved), under the grant's row lock.
  A voided or lapsed grant's expiry never moves again (it would bring credits
  back); its metadata still may. Credit types record no event (Stripe has none).
- **Reservations (`crres_…`, `services/billingEngine/creditReservations.ts`)
  are reserve → settle | release, exact (oxy ADR 0009).** A reserve takes the
  live grants by `priority`, then earliest `expires_at` (none last), then
  oldest, writing one `reservation` ledger row (`crbt_…`) per grant; a settle
  spends `amount` (≤ held) from those grants in the order they were taken
  (`settlement` rows) and returns the rest (`release`); a release or an expiry
  returns it all. Too few available is 400 `insufficient_credits` and holds
  nothing. `extend` moves a live hold's `expires_at` later (each time at most
  6 hours from now; `billing.credit_reservation.updated` with
  `previous_attributes`; the same value again changes nothing; an expired,
  settled or released hold is `credit_reservation_unexpected_state`).
- **A settle of a lapsed hold is a DIRECT DEBIT, never free and never
  silent** (`debitLapsed`). The hold's credits went back when it lapsed, but
  the work consumed them: under the reserve's locks and spending order,
  `amount` is debited from the live grants (`debit` ledger rows) and the
  reservation moves `expired` → `settled` (after its `expired` event when the
  sweep had not recorded it). If the available balance does not cover it, 400
  `insufficient_credits` and nothing is debited; the app applies its policy
  (Gemies stops the turn). Only `held` moves, by a CAS (`closeCreditReservation`) under the
  reservation's row lock, with its `billing.credit_reservation.*` event in the
  same transaction; repeating a settle (same amount) or a release answers the
  reservation unchanged.
- **Never overdrawn: a reserve or a debit LOCKS the customer's live grants of
  the type and reads their remainders in a LATER statement** (`lockForSpending`,
  then `spendableGrants`), whose READ COMMITTED snapshot sees every writer that
  held the lock before it. Never fold the remainder into the locking statement
  (its subqueries would read the snapshot from before the wait) and never
  debit a grant outside that lock. The lock order is fixed: reservations
  first (`SKIP LOCKED`, or the one being settled), then ONE id-ordered
  `FOR UPDATE` over the live grants and every grant the holds being closed
  took from; ledger writes take `KEY SHARE` on their grants in id order. A
  settle of a live hold, a release and an expiry only shrink holds, so they
  need only the reservation's lock.
  `creditReservations.realdb.test.ts` proves it with 30 concurrent reserves.
- **A write trusts `status`; a read also trusts the clock.** A hold past
  `expires_at` reads `expired` (closed at `expires_at`) and is back in
  `available_balance` before anything is written. The reserve closes the
  customer's lapsed holds itself (`lockLapsedHeldReservations`, SKIP LOCKED)
  before counting, a settle or release of a lapsed hold records the expiry
  first, and the scheduler's pass (`expireLapsedCreditReservations`, on each
  customer's clock, no job table) records the rest. A hold defaults to 15
  minutes and lasts at most 6 hours (`CREDIT_RESERVATION_EXPIRY`).
- **A reservation's `idempotency_key` is the app's unit of work, unique per
  merchant for ever**, on top of the `Idempotency-Key` header: a reserve with
  a used key answers that reservation (any status) when customer, type and
  amount match, and `credit_reservation_key_reused` otherwise.
- **A price's `credit_grant` grants when what sold it is PAID, in the
  transaction that records the payment, once per line**
  (`services/billingEngine/paidCredits.ts`). A payment-mode Checkout Session
  becoming `paid` (`completion.ts`, both the completing and the
  `unpaid → paid` branch) grants `amount` × each line's quantity; a session
  that sells credits creates its customer as `customer_creation: always`
  would. A subscription-mode session grants nothing itself: its charge is its
  first invoice's payment. An invoice becoming `paid` (`markInvoicePaid`, the
  one place) grants for each line whose price carries one and that charges —
  not a proration, a positive amount and quantity; a recurring price's line is
  period-bound (live until the line's `period_end`, or `expires_after` from its
  `period_start`), a one-time price's never lapses unless `expires_after` (from
  the payment). The grant names its line (`source_invoice_line_item_id` |
  `source_checkout_session_line_item_id`, a partial unique index each), so a
  retried completion or a replayed payment event inserts nothing and records
  no event. `source` on the wire names the line and its invoice or session.
- **What pays a buyer back voids the UNCONSUMED part of what they bought, never
  more; what turns out not to have paid it back brings back exactly what it
  voided.** Per grant, `target = floor(amount × credited / net(line)) +
  floor(amount × refunded / paid)`, capped at `amount`: `credited` is the
  line's amount on the invoice's ISSUED credit notes (a note that refunds
  counts once its refund succeeded, matched by `refund_id` or by
  `external_ref` = the note's id), `refunded` the payment's SUCCEEDED refunds
  no credit note made plus its LOST disputes' amounts (pro rata over every
  line of the order), `paid` its `amount_received`. Each of those sources gets
  its share of `target` in creation order (the step it adds to its kind's
  running floor, so the shares add up to `target` exactly), and what it took
  is one `credit_grant_voids` row (grant + source, unique). A source's row
  moves up towards its share by at most the grant's unconsumed rest (`amount`
  − voided − settled − held by a `held` reservation: credits in flight count
  as consumed), under the grant's row lock (id order, after the payment's own
  locks; credit code never takes a money lock) with the rest read in a later
  statement, the spending rule. When the shares reach `amount` the grant is
  also voided (`voided_at`, held by that source's row), so what a live hold
  returns later is gone too.
- **The way back, in the transaction that records it.** A refund that ends
  `failed` (a bank's rejection after it succeeded) or `canceled`, a credit note
  voided (or whose refund fails), a dispute that leaves `lost` (won after all,
  funds reinstated): the source stops counting and its row is RESTORED —
  exactly its `amount` leaves `amount_voided` (what was spent meanwhile stays
  spent), and `voided_at` clears when a paid-back source set it and what still
  counts no longer pays all of it back (a merchant's own `void` is never
  undone). On a lapsed grant the credits come back to `amount_voided` only:
  still lapsed, never spendable, the expiry never moves. Another counted source
  whose share was short takes from what came back first (its money still went
  back). A restored source never voids that grant again; voids made before the
  ledger existed have no row and never come back. One pass over the current
  rows (`followMoneyOnPayment` / `followMoneyOnInvoice`), so a replayed event
  moves nothing. It runs wherever money moves: `emitRefundEvents` when a refund
  reaches `succeeded`, `failed` or `canceled` (every refund, ours or imported,
  a withdrawal's included), `createCreditNote` and `voidCreditNote` in their
  transactions, the dispute drain when a dispute becomes or stops being `lost`
  and `closeDispute` (the merchant accepting it), and after an invoice's grants
  are made (a pre-payment note voids at once). Each move records
  `billing.credit_grant.updated` with `previous_attributes`.
- **What grants and voids nothing, on purpose.** A free trial's or a
  zero-amount period's line charges nothing, so it grants no credits (correct
  as built). A FairCoin-paid order is refunded by the merchant outside Peable
  (Peable holds no FairCoin), so it voids no credits (owner decision: left so,
  documented here).
- **`oxy_account` names the customer** on the balance and the reserve
  (`customerNamedBy`): the merchant's live customer of that account, or none —
  zero balances, `insufficient_credits`. A reserve by `oxy_account` needs the
  request to act for that account (`serviceActingAs.userId`, verified by Oxy),
  the rule and 403 of `POST /v1/customers` with `oxy_account`; by `customer`
  it does not. A credit type is named by id or by
  `lookup_key` (`findCreditTypeByRefForMerchant`).
