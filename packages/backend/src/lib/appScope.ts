/**
 * App scopes on the Oxy merchant (ADR 0027 D2, oxy ADR 0076).
 *
 * Every first-party product sells on ONE merchant, the Oxy application's
 * (`OXY_MERCHANT_APPLICATION_ID`). Each first-party app works on it inside its
 * own app scope, named by its registry declaration `commerce: { merchant:
 * 'oxy', app }`, which Oxy's live introspection answers for the verified
 * workload (`lib/http.ts` reads and checks it). This plays the part of a Stripe
 * restricted key, derived instead of minted: Peable stores no key.
 *
 * - `routes/paymentIntents.ts` `resolveScopedMerchant` resolves a scoped caller
 *   to the Oxy merchant in the caller's own environment, and every other
 *   resolution (`resolveMerchant`, `requireAuthenticated`) refuses it with 403
 *   `app_scope_forbidden`. A route reaches a scope only by saying so, and
 *   `routes/__tests__/appScopeCoverage.test.ts` holds the list.
 * - What a scope owns is a column: `products.app` and `credit_types.app`, set
 *   from the caller's scope at create and never changed. Everything else
 *   follows from them: a price is its product's, a checkout, subscription or
 *   invoice its lines' products', a grant or reservation its credit type's, an
 *   entitlement its features' products'. The SQL of each is `db/appScope.ts`.
 * - Customers are shared on the merchant (one per Oxy account, ADR 0027 D4): a
 *   scope reads them and writes none.
 */
import { createHash } from 'node:crypto';
import { OXY_MERCHANT_APPLICATION_ID } from '@peable.to/contracts/vocabulary';

/**
 * The scope a request is confined to: an app's slug, or `null` for a caller
 * that sees the whole merchant (its own credential, or a person in Orbit).
 */
export type AppScope = string | null;

/** Whether an object owned by `owner` (`products.app`, `credit_types.app`) is visible in `scope`. */
export function inScope(owner: string | null, scope: AppScope): boolean {
  return scope === null || owner === scope;
}

/**
 * The application whose merchant a verified caller acts on: the Oxy
 * merchant's for a caller in an app scope, its own otherwise. Read only after
 * `lib/http.ts` checked the declaration.
 */
export function merchantApplicationOf(caller: {
  readonly appId: string;
  readonly appScope: string | undefined;
}): string {
  return caller.appScope === undefined ? caller.appId : OXY_MERCHANT_APPLICATION_ID;
}

/**
 * The idempotency key a scoped request is stored under (ADR 0014 D3). Keys are
 * per merchant, and every app scope shares the Oxy merchant: without its own
 * namespace one app's retry could replay another app's stored answer. The
 * header key is hashed so the stored key keeps the column's 255-character rule
 * for any header the caller may send.
 */
export function scopedIdempotencyKey(scope: string, key: string): string {
  return `app:${scope}:${createHash('sha256').update(key).digest('hex')}`;
}

/**
 * The name a scoped app gives its connected accounts (ADR 0027 D2): every
 * `external_ref` starts with `<app>:`. The Oxy merchant is shared by every app
 * scope, so the name is what says whose a seller is, with no column: a scope
 * creates only under its own prefix and sees only what carries it, and two apps
 * cannot collide on a ref because no two slugs share a prefix.
 */
export function accountRefPrefix(scope: string): string {
  return `${scope}:`;
}

/** Whether a connected account named `externalRef` is visible in `scope`. */
export function accountInScope(externalRef: string | null, scope: AppScope): boolean {
  return scope === null || externalRef?.startsWith(accountRefPrefix(scope)) === true;
}
