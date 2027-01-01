<!-- Moved verbatim from AGENTS.md; the rules below are unchanged and binding. -->

# Checkout Sessions, Payment Links, branding and emails (Orbit Phase 3)

A card Checkout Session represents one merchant of record. For marketplace
orders the platform specifies the seller or groups its lines into one
session per seller. Confirming creates a direct charge on that seller's
account. A mixed-seller order can use the multi-recipient FairCoin path when
the platform offers FairCoin only. Hosted and SDK card fields use the
`provider_account` context issued to the payer alongside the public key.

A platform sets its commission as the direct charge's application fee with
`payment_intent_data.application_fee_amount` (ADR 0015, amendment 2027-01-01):
stored on the session, re-judged at confirm against the total the payer pays,
and a payer edit that would bring the order below it is refused. Omitted, the
default fee applies. A card-only seller named by `connected_account` is stored
on the lines, because a session stores a seller only with its FairCoin network.

Whether a seller can take a direct charge is `direct_charges_ready` on the
`connected_account` and `account` objects (ADR 0015, amendment 2027-01-02), never
`payable` (a settlement by transfer; a direct-charge account is never payable).
The field and the charge-time check (`assertDirectChargeReady`) are one rule,
`directChargeBlocker`: change it there and nowhere else.


A Checkout Session is an ORDER (`services/checkout/`): priced lines
(`checkout_session_line_items`, each keeping a snapshot of the price it was
priced with), at most one discount, Peable Tax and the fields to collect. Its
rules, each of which is easy to undo:

- **One tax transaction per charge.** A PAYMENT session commits its own tax
  calculation when it completes paid; a SUBSCRIPTION session never does: its
  charge is its first invoice's payment, and the engine commits that invoice's
  tax when it is paid (`commitInvoiceTax`). Committing both counted the sale
  twice in the tax report (fixed 2026-12-19; `bun run --cwd packages/backend
  tax:duplicate-session-report` counts what sessions recorded before, read-only).
  Credits follow the same rule (ADR 0027 D6): a PAYMENT session grants its
  lines' price `credit_grant`s in the transaction that makes it paid
  (`grantCreditsForPaidSession`, once per line), a subscription session's
  first invoice grants them, and a session that sells credits creates its
  customer at completion even under `customer_creation: if_required`.

- **An order charges in ONE currency, chosen at create (ADR 0027 D10).**
  `currency` (strict: a catalog price without it is refused by its line), else
  the customer's billing currency when EVERY catalog price carries it (a
  preference, never a refusal: otherwise the lines' own currency), else the
  lines' own. Each catalog line is priced through `pricesInCurrency` (its own
  amount or its `currency_options` entry) and snapshots that amount. A
  subscription session's subscription bills in the session's currency, and a
  first PAID one-time order fixes the customer's currency
  (`claimCustomerCurrency`); a customer who already bills in another currency
  keeps it.

- **FairCoin is always offered, and nothing turns it off (ADR 0021).** A fiat
  order's `payment_method_types` is `['card', 'faircoin']` (a FAIR one's
  `['faircoin']`) and the session carries the payee's `network`; a session
  `payment_method_types` without `faircoin` is 400 `payment_method_locked`, and
  `['faircoin']` on a fiat order is a FairCoin-only one (`card_offered = false`:
  the fiat methods are the merchant's to turn off, FairCoin never is).
  The payer chooses at confirm (`payment_method_type`). FairCoin on a FIAT
  order is a FairCoin PaymentIntent for the QUOTED FAIR amount
  (`services/faircoin/quote.ts`, the ONE reader: Explorer FAIR/USD `wfair-base`
  ≤ 120 s, ECB reference rates ≤ 5 days for other fiat, exact bigint ceil, a
  10-minute quote stored on the intent as `faircoin_quote`), linked like any
  payment and compared by `orderAmountOf` (the quote's fiat amount). A stale or
  missing price fails CLOSED for FairCoin only (`price_unavailable`, 503
  `faircoin_price_unavailable`) — never a cached or guessed rate. Choosing the
  other method REPLACES an unpaid payment in one transaction that links the new
  one first and then cancels the old (a card at the provider before it); a
  quoted payment that lapses UNLINKS (the order stays open), never expires the
  session. It is pricing, not exchange: Peable never holds, buys, sells or
  converts FAIR. A fiat session naming a seller pays the seller's key in
  FairCoin; its card payment is the merchant's own charge.

- **The payment exists only once the payer confirms** (`POST
  /v1/checkout_sessions/:id/public/confirm`), created with the amount the
  session computed and the idempotency key `checkout:<cs>:<amount>`, so a
  retried confirm finds the same payment and a re-priced order a new one.
  Nothing about creating a session, or visiting a payment link, mints a payment
  or reserves an address.
- **Completion is the payment's, never a client's.** `recordIntentEvent` calls
  `followIntentForCheckout` (and `applySetupResult` calls
  `followSetupIntentForCheckout`) in the transition's transaction: succeeded →
  `complete`/`paid`; manual-capture authorized → `complete`/`unpaid`; FairCoin
  `processing` → `complete`/`unpaid`, then `async_payment_succeeded|failed`;
  cancelled → open session `expired` (a quoted FairCoin payment: unlinked).
  The rail is the PAYMENT's, never the session's (a fiat order can be a
  FairCoin sale). Hosted/embedded checkout redirect or post
  `complete` only after re-reading the session — never on a provider callback.
- **Totals come from `services/checkout/totals.ts` over `pricing.ts`** — the
  discount is the order's, a percentage rounded per line, an amount off
  allocated in proportion; tax is priced on the discounted line. Tax fails
  CLOSED: `automatic_tax.status: failed` blocks confirm, never zero.
- **Tax is priced BEFORE the payer sees a total and a button, from the country
  alone.** The public GET prices an unpriced order (`primeSessionTax`) with the
  billing country the payer gave, else the one the edge places the connection
  in (`CF-IPCountry`, believed only when `CF-Connecting-IP` matches `req.ip`;
  `lib/payerLocation.ts`); a country change re-prices through the payer's edit.
  The checkout records the billing address AND the IP country as evidence, and
  passes `declaredCountryIsEnough` so an EU/GB payer with one kind, or a
  contradicting one (VPN, travel), is taxed where they declared (rule
  `declared_country`) instead of being refused. A digital good asks for a country
  (state and postal code only where tax follows them), never a street address.
  Confirm reuses a calculation that is still in force, so a provider outage
  cannot fail a payer who already saw their price. The tax API's own
  `/v1/tax/location_evidence` still enforces the strict two-item rule; the
  billing engine's invoices use the same declared-country option, because a
  subscription's first invoice precedes any card.
- **A merchant that does not sell somewhere unregistered refuses the payer
  before any payment (ADR 0027 D9).** `assertSellsToPayer` runs in `priceOrder`
  (every payer edit and every re-pricing confirm) and at confirm on a price that
  still stands: a payer placed in the merchant's `refuse_in` with no approved
  registration covering them is 400 `tax_registration_required` on
  `customer_details[address][country]`, with automatic tax on (placed by the
  billing country, once given) or off (the billing address if collected, else
  the connection's country; nothing places them → refused). The hosted checkout
  shows its own localized `taxRegistrationRequired` at that field, and
  `PeableSheetCheckout` its own `error.taxRegistrationRequired` (same words),
  never the gateway's English sentence.
- **Public confirm is idempotent by the session, not by a header.** The card
  payment is keyed `checkout:<cs>:<amount>` (a cancelled one is skipped to
  `…:after:<pi>`, as a retired FairCoin one is), a session that already links a
  payment answers as it is, and the payer routes carry no `Idempotency-Key`
  layer: a retried or double-submitted confirm cannot create a second payment.
  A voided invoice retires the payment it links (`retireInvoicePayment`) after
  the void commits, so no payer can pay an order that no longer exists.
- **Payers never read the server's English or a provider's text.** The checkout
  chooses its message by the error `code` (`lib/apiError.ts`, 15 locales); only
  a field's own refusal (it names a `param`) keeps the gateway's words.
- **A promotion code's redemption is reserved at confirm and counted at
  completion.** The confirm links the payment in ONE transaction under the
  code's (and coupon's) row lock, counting the open sessions already holding
  it; completion increments `times_redeemed` in one guarded `UPDATE`. A
  read-then-write here gives the last redemption to two payers.
- **Every session write is a compare-and-swap** — the payer's edit on
  `updated_at` and "no payment yet", completion and expiry on `status`.
- **Payer routes are anonymous** (`…/public`, `…/public/confirm`, `GET
  /v1/payment_links/:id/public`, `POST /v1/payment_links/:id/checkout_sessions`):
  authorized by the session's `client_secret` in `X-Peable-Client-Secret`,
  never an Oxy session, never a URL. A checkout event is merchant-scoped and carries no
  `payment_intent_id` (`events_intent_event_has_intent_check`).
- **A multi-seller order pays every seller in ONE FairCoin transaction (ADR 0021
  D6).** A line may name its seller (`line_items[].connected_account`, exclusive
  with the session's). FairCoin's quoted total is split by each recipient's
  lines' `amount_subtotal` in `services/faircoin/split.ts` (bigint, largest
  remainder, ties to the earlier recipient) — never re-derive it; one address is
  reserved per output on THAT recipient's cursor; the intent's outputs are
  `payment_intent_outputs`, read through `faircoinOutputsOf` (an older intent is
  its one output). The watcher pays only when EVERY output is paid; one short is
  `canceled` `underpaid`. A seller not ready makes FairCoin unavailable
  (`faircoin_wallet_missing`), never refuses the order; a share at or below dust
  is 409 `faircoin_amount_too_small`. The card payment stays the merchant's
  platform charge (it pays sellers with transfers). There is never a fee output.
- **`payment_intent_data.metadata` is copied to every payment a session creates**
  (each method, each quote; ADR 0021 D8) — a platform matches events by its own id.
- **Immediate performance is the payer's express request, never assumed
  (ADR 0027 D9).** `consent_collection.immediate_performance: { terms_version }`
  (sessions in `payment` and `subscription` mode, every merchant, no opt-out
  flag) renders an UNTICKED checkbox; only the payer's own `consent:
  { immediate_performance: 'accepted' }` on `…/public` records it, as
  `consent.immediate_performance { terms_version, accepted_at }` (the first
  time it was given), and confirm refuses without it (`parameter_missing`,
  `consent[immediate_performance]`). Completion copies it, in its transaction,
  onto the payment and (through the fulfiller) the subscription
  (`immediate_performance_consents`): a withdrawal reads it from there, never
  from a request. A link cannot ask for it yet.
- **`mode: 'subscription'`** is validated and refused with 400 `param: mode`
  until the billing engine calls `registerSubscriptionCheckoutFulfiller`.
- **Payment links are over prices**; their lines are fixed once shared and only
  contribution links keep an `amount` (`payment_links_amount_shape_check`). A
  link visit's `Idempotency-Key` is unique per link
  (`checkout_sessions_link_operation_key`).
- **Branding** is a closed set or a validated colour (`merchant_branding`);
  the icon is the avatar and the logo the merchant's `business_logo` File —
  written through `applyMerchantPatch`, never a second copy.
- **Emails are an outbox** (`customer_emails`, enqueued in the change's
  transaction, deduplicated per subject) rendered at send time and handed to
  the INJECTED `Mailer` (`services/email/mailer.ts`); no shared Oxy mail
  client exists, so production registers an adapter over the outbound relay
  (<https://github.com/OxyHQ/oxy-infra/blob/main/docs/outbound-mail-relay.md>, private). Receipt numbers are claimed by one
  upsert (`claimReceiptNumber`), the receive cursor's pattern.
- **The payer surfaces never poll.** The sheet (`PeableSheetCheckout`) and the
  hosted page read the order ONCE when they open; after that only the gateway's
  realtime push for the payment (`intent.updated`, one session re-read per
  distinct change) or the payer coming back (tab visible, app active; at most
  once in five seconds) reads it again. No `setInterval`, no retry loop; an
  ended order (complete, expired, succeeded, canceled) makes no request and
  closes its channel. Tests count requests per mount
  (`packages/sdk/__tests__/support/sheetNoPolling.tsx`). A failure reads as the
  surface's own localized words (`error.rateLimited`, `error.unavailable`),
  never as the provider text; the SDK's `Peable request failed with status N` is
  for logs.
