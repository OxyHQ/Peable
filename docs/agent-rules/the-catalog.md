<!-- Moved verbatim from AGENTS.md; the rules below are unchanged and binding. -->

# The catalog (ADR 0018)

Products, prices, coupons and promotion codes are Orbit rows with no provider
binding. The four resource files list their routes once as data
(`routes/catalog.ts`); `catalogRoutes.ts` mounts that list on `/v1/*` AND on the
dashboard, so the two surfaces cannot drift. Every write goes through
`services/catalog/catalogService.ts`, which commits the row with its event.
**A price never changes what it charges** — only `active`, `nickname`,
`metadata`, `lookup_key` and an `unspecified` `tax_behavior` move; a new amount
is a new price. **`currency_options` (ADR 0027 D10) are part of what a price
charges**: written with the price (`insertPrice`, table
`price_currency_options`) and never updated — a new option or amount is a new
price that takes the lookup key. Only a per-unit, non-metered fiat price has
them, keyed by uppercase fiat codes other than its own (never `FAIR`); the wire
includes them only on `expand[]=currency_options`. **A price's `credit_grant`
(ADR 0027 D6, Peable extension) is part of what it sells**: `{ credit_type,
amount, category, expires_after, priority }`, units of the merchant's credit
type (named by id or `lookup_key`) per unit sold, written with the price
(`insertPrice`, table `price_credit_grants`) and never updated — different
credits are a new price. A tiered price cannot carry one (a unit's worth in
credits must not depend on how many were bought) nor can a metered one (it
bills usage after the period: no unit is sold); `price_data` and
`default_price_data` take none. Under catalog review it is part of the frozen
`create_price` request and its dry run. What paying for it grants is the
billing engine's (`paidCredits.ts`, see the billing engine rules). **Amounts come from `services/catalog/pricing.ts` only** (pure,
bigint, half-up percent discounts, Stripe's graduated/volume tiers): checkout,
invoices and renewals must call it, never re-derive; the amount in another
currency is `priceInCurrency` / `pricingPriceInCurrency`, which refuses a
currency the price does not carry — never a conversion. A coupon id is never
reused (deleted coupons are tombstones), a promotion code is unique among
ACTIVE codes case-insensitively, and there is no `price.deleted` /
`promotion_code.deleted` — those objects are archived, not deleted.

**Catalog review: a price change needs a second person (ADR 0027 D11).** On a
merchant whose billing settings require it (`billing_settings.catalog_review`,
off by default), a new price, a price's `active` / `lookup_key` (set, clear or
`transfer_lookup_key`) / `tax_behavior` moving, a product's `active` or
`default_price` moving (what people can buy, and at what price), attaching or detaching a
product's feature, a feature's `active` and turning review off are PROPOSALS
(`catalog_change_proposals`, `ccp_…`). `services/catalog/catalogReview.ts` is
the ONE way those writes happen — every route hands it the change, and the
writers it calls (`createPriceIn`, `updatePriceIn`, `updateProductIn`, `attachProductFeatureIn`,
`detachProductFeatureIn`, `updateFeatureFieldsIn`, `changeBillingSettingsIn`)
run in its transaction and judge nothing (`catalogReviewIsTheOnlyPath.test.ts`).
A person in Orbit gets 202 with the proposal: its request body frozen, a digest
of the catalog it was proposed against, and a dry run of the change under a
rolled-back savepoint, so a change that would be refused is refused now. A
service credential gets 403 `catalog_review_required` (and so does
`default_price_data` on a product create): a proposal needs a person behind it,
and a credential's could be approved by ONE admin. A decision is Orbit's
(`…/catalog_change_proposals/:id/approve|reject`, `money`); approval is never
the proposer's (also `catalog_change_proposals_two_people_check`), recomputes
the digest under the change's locks and applies only when it is unchanged —
otherwise, or after 14 days, the proposal EXPIRES (`catalog_change_stale`) and
nothing applies. The proposal, the decision and the applied change's own events
commit together. `nickname`, `metadata`, a product's other fields and anything that moves
nothing are not reviewed and apply at once.

**App scopes (ADR 0027 D2).** On the Oxy merchant each first-party app owns
the products and credit types whose `app` names it (`products.app`,
`credit_types.app`): set from the verified caller's scope at create — never
from an API body — or named by a person in Orbit (the dashboard's create takes
`app`, and only on the Oxy merchant; Orbit asks for it there). It never
changes. A scoped request sees and writes only its own: prices only on its
products, checkouts only of its catalog (no `product_data`, sellers or
coupons), and a product or price of another scope is an unknown id. The
catalog review still judges a scoped price write exactly as any credential's
(403 `catalog_review_required` on the Oxy merchant). The full rule and its
enforcement points are in [auth](auth.md).
