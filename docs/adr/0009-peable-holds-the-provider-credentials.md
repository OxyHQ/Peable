# ADR 0009 — Peable holds the provider credentials

**Status:** accepted. ADR 0015 specifies the charge model and the live release gate.
**Supersedes:** ADR 0001 D3.
**Date:** 2026-09-19. Amended 2026-12-02.

## Context

Peable serves Oxy's own products, independent merchants, and platforms that
manage sellers. An Oxy application credential identifies the Peable customer
and environment. The seller's card capability and account standing come from
the provider account associated with that customer or seller.

## Decision

Peable operates the Stripe platform credentials. Merchant and marketplace
integrations authenticate with their Oxy application credential. Oxy's own
products use verified workload authority under Oxy ADR 0049, as described in
[first-party authority](../first-party-authority.md). Peable resolves the
customer by `(oxy_app_id, environment)`.

[ADR 0017](0017-test-and-live-in-one-deployment.md) selects the provider key
from the credential's environment for a new operation and from the stored
object for later operations. A direct charge additionally carries the
connected account that owns it. Creation, confirmation, credential reads,
refunds, disputes and reconciliation use that account in the same mode.

| Sale | Charge account | Merchant of record |
|---|---|---|
| Oxy sells its own product | Oxy's Stripe platform account | Oxy |
| An independent merchant sells its own product | The merchant's Stripe connected account | The merchant |
| A marketplace seller sells its product | The seller's Stripe connected account | The seller |

Peable's application fee is collected by Stripe. A marketplace creates a
separate direct charge for each seller's portion of a cart. Stripe collects
KYC and covers connected-account negative balances for accounts configured
with Stripe fees and losses under [ADR 0015](0015-orbit-funds-flow.md).
Oxy remains responsible for its own platform balance.

## Consequences

- Orbit embeds Connect for the merchant's own account. A marketplace embeds
  Connect through the Peable SDK in its own seller dashboard. Stripe receives
  identity documents and bank details in the embedded components.
- Existing payment history keeps the account context of the original charge.
  Operations on that history continue to use the original account and mode.
- The production gate stays closed until provider eligibility and the legal
  release conditions in ADR 0015 are met.
