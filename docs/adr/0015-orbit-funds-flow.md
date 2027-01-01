# ADR 0015 — Embedded Connect and direct charges

**Status:** accepted for implementation. Third-party live payments remain gated.
**Refines:** [ADR 0009](0009-peable-holds-the-provider-credentials.md).
**Date:** 2026-11-03. Amended 2026-12-02, 2026-12-03, 2027-01-01 and 2027-01-02.

## Context

Peable supplies payment processing and mirrors provider movements in Orbit.
Stripe holds the funds, collects its processing fees, and pays out to the
business that made the sale. Peable earns an application fee on direct
charges. The arrangement requires legal review in the launch jurisdictions.

## Decision

### 1. Accounts, onboarding, and seller access

- New card accounts use Accounts v2 with `dashboard: none` and both
  `defaults.responsibilities.losses_collector` and `fees_collector` set to
  `stripe`. Stripe collects KYC and covers connected-account negative balances.
  The account's payment capability, Stripe requirements and payout standing
  come from the provider. The embedded components send sensitive documents
  and bank details directly to Stripe.
- An independent merchant manages its own `connected_accounts` row
  (`role = 'merchant'`) in Orbit. For a marketplace, the platform is Peable's
  customer. Each store has a separate account (`role = 'seller'`) owned and
  managed by that platform, keyed by platform and `external_ref`. The seller
  works entirely in the platform's store and dashboard. Peable sends no
  seller onboarding email and requires no Peable session from the seller.
- The platform calls the seller-account API during store creation. It relays
  the seller's Oxy profile details where known, including contact name, email,
  country and business type. The store can open before payment activation.
  The platform uses the SDK's embedded onboarding for currently due
  requirements and shows Stripe's notification banner for later requirements.
  Card charges require an active card capability and provider authorization.
  Payouts have their own readiness and may require bank details or further KYC.
- The store form includes an unticked checkbox linking the Oxy Terms of
  Service (section 24), Oxy Privacy Policy and Stripe Connected Account Agreement. Peable
  records the explicit acceptance with its timestamp, agreement version,
  platform merchant ID, seller account ID, Stripe account ID, user agent and
  a keyed IP hash when available. Orbit records the authenticated Oxy user
  and takes the request context itself. The platform relays its seller's
  browser context with the acceptance. Stripe accepts its agreement directly
  in embedded onboarding. Its API rejects relayed terms acceptance when
  `requirements_collector` is `stripe` (`tos_acceptance_on_behalf_not_allowed`).
- `POST /v1/account_sessions` uses the caller's own account or a seller owned
  by the authenticated platform (`Peable-Account: ca_…`). Each short-lived
  credential enables the requested components and is issued afresh. Orbit
  uses onboarding, account management and notifications. The browser SDK
  also renders seller payments, including their refunds and disputes,
  payouts and balances in the platform's brand.

### 2. Charge ownership

| Sale | Charge and merchant of record |
|---|---|
| Verified first-party Oxy own sale without a seller | Platform charge on Oxy, with no application fee |
| Independent merchant | Direct charge on its connected account |
| Marketplace seller, including Mercaria sellers | Direct charge on that seller's connected account |

Every third-party charge identifies one merchant of record and one Stripe
account. A platform groups a multi-seller card cart by seller and opens one
Checkout Session per group. Peable rejects a card session containing several
sellers and rejects a charge when its specific account is missing, unowned,
unready, or configured for a different loss model. The same cart can still
use FairCoin's multi-recipient transaction when offered as FairCoin-only.

Peable stores the direct charge's account on the payment before creation. The
provider call, payer's card fields, webhook validation, refunds, disputes and
settlement reads use that same account. Existing destination and platform
charges keep their original context. Historical transfers can be reconciled
through their original rows. New platform own-sale and direct payments do not
fund seller transfers. Direct card checkout supports one-time, automatically captured payments
with the connected account's payment method settings.

### 3. Fees and release

A direct charge carries one application fee, in base units of the charge's
currency, taken when the payment succeeds. Peable's default is 2%, rounded half
up, and no fee is sent when it rounds to zero. An authenticated platform that
owns the seller account may set the fee itself with `application_fee_amount`
(see the amendment of 2027-01-01). The provider deducts its processor fee from
the connected account and records the application fee separately. Fee and
fee-refund records come from the provider's events and are reconciled against
the payment's account.

Keep `ORBIT_THIRD_PARTY_LIVE_PAYMENTS` off until all release conditions are
met. Stripe must enable Connect on Peable's platform and accept the requested
Accounts v2 configuration in test mode. Verify the onboarding, charge,
refund, dispute and payout paths in that environment. Publish the approved
agreements, confirm the fee invoicing and acceptance arrangement with Legal,
and enable the direct-charge event types on the Connect webhook endpoint
before live operation. The production flag requires separate approval.

**§4 — ledger, balance, payouts.** `balance_transactions` (`txn_…`) are the
provider's own transactions for the account (listed with `Stripe-Account`), copied
verbatim and keyed by the provider id (`ingestion_key`), so ingestion is
idempotent; a recorded transaction whose figures differ is a mismatch, never an
overwrite. `ledger_entries` post one `recognized` journal per transaction (`±net`
against `external`) and one `released` journal when the provider makes pending
funds available; every journal sums to zero (`postJournal` refuses otherwise, and
the reconciliation re-proves it). `GET /v1/balance` sums the entries; a merchant
without an account gets 404 `account_missing`, never zeros. A first-party
merchant's ledger is its platform charges' transactions, read charge by charge and
attributed to it; the platform's own payouts are the operator's treasury and on no
merchant's ledger. `payouts` (`po_…`) mirror the provider (`payout.*` on the
Connect endpoint, re-read), and `POST /v1/payouts` instructs one only on a manual
schedule — the provider executes it. A paid payout's transactions are read with
the `payout=` filter and attached (`GET /v1/reports/payout_reconciliation`).

**Reconciliation.** Daily (`services/money/reconciliation.ts`): per account, the
provider's transactions and payouts of the last seven days against the ledger;
`missing_in_ledger`, `amount_mismatch`, `status_mismatch`, `missing_at_provider`,
`payout_mismatch`, `unbalanced_journal` are recorded in `reconciliation_mismatches`
(warned in the log, listed in Orbit), and only after the comparison does the run
perform the ordinary ingestion; the next run closes what it no longer sees.
Nothing is corrected silently.

**§5 — FairCoin.** A FairCoin payment reaching `succeeded` posts an
`informational` entry for its amount in the transition's own transaction, and a
reorg that rewinds it posts the reversal; on-behalf payments are the seller's.
`informational` is never part of a payable balance.

## As built: the settlement of a refund and of a dispute

§4's rule — a figure the provider has not given is `null` with a status, never
`0` — first lived in one read: `GET /v1/payment_intents/{intentId}/settlement`
(`refunds.settlement`), what a payment's charge brought into the balance.  The same
account context applies to refunds and disputes. Two reads
were added beside it, live and unstored like the first:

- `GET /v1/refunds/{id}/settlement` (`refunds.refundSettlement`): the refund's
  own balance transaction. A refund the provider never acknowledged, and one
  that `failed` (its debit is undone by a second transaction) or was `canceled`,
  is `unknown`.
- `GET /v1/disputes/{disputeId}/settlement` (`disputes.settlement`): the
  dispute's WITHDRAWAL — the negative balance transaction, principal plus
  dispute fee. An inquiry moves no money and is `unknown`; the reinstatement of
  a won dispute is a later movement this does not report.

They answer the ONE `settlement` object, generalised additively: `refund` and
`dispute` (expandable, `null` on a payment's) name whose movement it is beside
`payment_intent`. The signs are fixed for all three: `gross` is the MAGNITUDE of
the movement, `fee` the provider's fee on it as the provider signs it (positive
charged, negative returned — a refund's is usually `0`), `net` the SIGNED effect
on the balance, so `net = gross − fee` for a payment and `net = −gross − fee` for
a refund or a dispute; `currency` is the settlement currency and
`exchange_rate` is present only when a conversion happened. `fee` is therefore a
signed amount on the wire (a payment's is never negative). The seam is the same
`SettlementReportingProvider` (`getRefundSettlement`, `getDisputeSettlement` by
the provider's object ids, each `UNKNOWN_SETTLEMENT` without a balance
transaction), reached only through `settlementReport.ts`'s one never-throwing
read in the row's own mode and charge account (`selectStoredProvider`). As with the payment's, it
reports what moved and attributes the cost to nobody.

## Consequences

- Stripe keeps and pays the merchant's funds directly. Orbit reports balances
  and payouts from Stripe's account data.
- The production gate applies to every third-party card charge and connected
  seller payout, including on an Oxy-operated marketplace.
- Provider expansion is recorded as proposed work in
  [ADR 0026](0026-payment-orchestration.md).

## Amendment (2026-12-03): the gate and the default fee are constants

`ORBIT_THIRD_PARTY_LIVE_PAYMENTS`, `ORBIT_FEE_PERCENT_BPS` and `ORBIT_FEE_FIXED`
are retired. The owner had opened the gate in production (`true`) and the default
fee was never set (zero), so `config.orbit` now holds the constants
`thirdPartyLivePayments: true`, `defaultFeePercentBps: 0` and
`defaultFeeFixed: {}`. A fee that an agreement names belongs in `fee_schedules`.
To close the gate again, change the constant and deploy.

## Amendment (2027-01-01): a marketplace sets its commission as the application fee

**Decision.** A marketplace platform that owns the seller account sets the
application fee of a direct charge itself, so its own commission is the fee.
Peable's API and SDK say `application_fee_amount`; which provider moves the
money is Peable's concern, and nothing provider-specific reaches the platform.

- **Where.** `application_fee_amount` on `POST /v1/payment_intents`, and
  `payment_intent_data.application_fee_amount` on `POST /v1/checkout_sessions`
  (the PaymentIntent a session creates is created later, when the payer
  confirms, so the session stores the fee: `checkout_sessions.payment_intent_application_fee_amount`).
- **What counts.** A canonical non-negative base-unit integer string, at most
  the amount of the payment; `"0"` takes no fee and is stored as none.
  Omitted, Peable's default applies, exactly as before. The fee is judged
  against the amount the payer actually pays: again at confirm, and a payer
  edit (quantity, promotion code) that would bring the order below the fee is
  refused, so an order the payer can see is always one that can be charged.
- **Who.** Only for a seller the authenticated platform owns: the request must
  name `connected_account`, and an unowned, unready, or unknown seller is
  refused as before. A card Checkout Session still belongs to one seller; a
  multi-seller card cart is still refused. An independent merchant charging
  its own account, and the FairCoin rail, take no such fee. An Oxy first-party
  platform sets any fee within those bounds. Any other platform sets at least
  Peable's default, so the fee Peable earns cannot be bargained away by a
  request. The legacy `transfer_data` and `on_behalf_of` stay refused.
- **What it is not.** A fee the platform set is not Peable's rate:
  `application_fee_rate_bps` is present on a payment only while its stored fee
  IS the default. A different idempotent replay (same `Idempotency-Key`,
  another fee) is a conflict.
- **A seller with no FairCoin wallet.** A session names its seller in
  `checkout_sessions.connected_account_id` only together with the FairCoin
  network the seller is paid on. A card-only seller named by the session's
  `connected_account` is therefore recorded on each line, as a per-line seller
  already is; before this amendment that request failed with a 500.

**Refunds, disputes, webhooks and settlement reads** need no new path: every
call about a direct charge, and about its refunds and disputes, is sent to the
account the payment stored (`payment_intents.charge_account_id`), and a
provider event naming another account is refused. `POST /v1/refunds` with
`refund_application_fee: true` asks the provider to give the application fee
back in proportion to the amount refunded: the whole fee on a full refund, a
share on a partial one, whoever set the fee. Without it the fee stays with the
platform. Peable sends the instruction and records the provider's own fee
refund (`application_fee.refunded`, `amount_refunded`); it never computes the
share itself. This is tested against the fake provider and the provider
adapter's request; the proportion itself is the provider's documented
behaviour and has not been exercised against a live account.

## Amendment (2027-01-02): whether a seller can take a direct charge is one rule, and the account says it

`payable` (payouts enabled and `transfers` active) is about settling to a seller
by transfer, the separate-charges model this ADR replaced. A direct-charge
account asks for `card_payments` only, so it is never `payable` and it sells. A
platform that gated its sellers on `payable` or `transfers_capability` kept
every such seller out.

- **One rule.** `directChargeBlocker` (`services/money/directChargeReadiness.ts`)
  is the only statement of what a direct card charge needs: a card half, a card
  provider on for the account's mode, the current payment terms accepted, the
  provider account opened for direct charges, `card_payments` active, and
  charges enabled. The charge (`assertDirectChargeReady`, a fresh provider read,
  when a payment or Checkout Session is created) and the accounts' public fields
  both call it; they can differ only in how fresh the facts are.
- **On the wire**, additive, on `connected_account` and `account`:
  `direct_charges_ready` (boolean) and `direct_charges_blocker`, `null` exactly
  when ready, else the first missing thing, in order: `no_card_account`,
  `provider_unavailable`, `terms_not_accepted`, `not_synced`,
  `account_not_configured`, `card_payments_not_active`, `charges_disabled`.
  They are read from the last provider read (`last_synced_at`); nothing in them
  names a provider. `payable`, `transfers_capability` and `payouts_enabled` are
  unchanged and keep their meaning for transfers.
- **Stored.** `connected_accounts.direct_charges_configured` (migration 0153, a
  nullable column: NULL is "not read yet", not `false`, which is an older,
  transfer-only account). It is written with every provider read; a change in it
  is a `connected_account.updated`. Existing rows are NULL, so they report
  `not_synced` until read; the account sync reads those first (before any
  other, whatever their last sync), and `POST /v1/connected_accounts/{id}/refresh`
  reads one at once. `not_synced` is the only state in which the field is `false`
  and a charge would succeed, because the charge reads the provider itself.
