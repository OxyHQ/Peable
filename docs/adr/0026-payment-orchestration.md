# ADR 0026 — Payment orchestration across licensed providers

**Status:** proposed, not scheduled. Nothing in this ADR is built, and no work
is planned for it. It records a direction so later choices do not close it off.
**Relates to:** ADR 0009 (Peable holds the provider credentials), ADR 0015
(fiat funds stay at the provider).
**Date:** 2026-12-02.

## Context

Peable runs card payments on one provider, Stripe Connect. Each merchant has a
connected account, and third-party charges are moving to direct charges on
that account (ADR 0015, issue #325).
One provider is a single point of failure for pricing, coverage, risk appetite
and availability. Some markets are also better served by other rails, such as
open banking or SEPA Instant account-to-account payments.

## Idea

Peable could route a merchant's payments to one of several licensed payment
providers, chosen per merchant, per method or per market, behind one Peable API
and one Orbit dashboard.

Candidates to evaluate when this is scheduled:

- open banking / SEPA Instant payment initiation through a licensed PISP;
- Adyen for Platforms;
- Mangopay;
- Lemonway.

## Constraints any design must keep

1. **Oxy never holds funds.** Every provider must be a licensed entity that
   holds the merchant's funds in the merchant's own account (or a segregated
   account in the merchant's name) and pays the merchant directly. A provider
   that would require funds to land on an Oxy account first does not qualify.
2. **No collect-then-split path.** The internal interface must not offer
   "collect to Oxy, then pay out or transfer to the merchant". Peable's fee is
   taken by the provider at charge time, like Stripe's
   `application_fee_amount`.
3. **The provider is invisible.** Merchants and payers deal with Peable and
   Orbit only. KYC, onboarding and account management are embedded in Orbit, as
   ADR 0015 does for Stripe.
4. **Provider per merchant and per payment.** The provider is recorded on the
   merchant's account and on every payment, so every later operation (refund,
   dispute, payout status, webhook) goes to the provider that took the payment.
5. **Losses and KYC stay with the provider.** The provider runs KYC and covers
   negative balances, as Stripe does with `losses_collector: stripe`.

## Why not now

There is one provider, and its direct-charge model is not live yet. An
abstraction built for one implementation would guess at the others. The
existing seam (`services/providers/provider.ts`, keyed by `(provider, mode)`
since ADR 0017) is enough to add a second provider when one is chosen.

## Consequences

- No code changes. When a second provider is scheduled, a new ADR supersedes
  this one with the chosen provider, the interface and the migration.
- Designs that would block this direction need a reason. Examples: storing a
  Stripe id where a provider-neutral reference belongs, or exposing provider
  names to merchants or payers.
