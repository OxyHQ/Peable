import { and, eq, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';
import type { DatabaseOrTransaction } from './postgres';
import type { AppScope } from '../lib/appScope';
import {
  checkoutSessions,
  creditBalanceTransactions,
  creditGrants,
  creditReservations,
  creditTypes,
  entitlementFeatures,
  invoices,
  prices,
  products,
  subscriptions,
} from './schema';

/**
 * What an app scope sees on the Oxy merchant (ADR 0027 D2), as ONE predicate
 * per resource family, ANDed into that family's own list, search and count
 * (`lib/appScope.ts` says why each follows from `products.app` or
 * `credit_types.app`). `undefined` for a caller with no scope: the whole
 * merchant, exactly as before.
 *
 * A row outside the scope is invisible, not forbidden: a list skips it and a
 * retrieve answers the 404 an unknown id gets, as another merchant's id does.
 * The subqueries name their outer row by its column (`"prices"."product_id"`),
 * so these belong in a WHERE over the family's own table, never in RETURNING.
 */

function scoped(scope: AppScope, predicate: (app: string) => SQL): SQL | undefined {
  return scope === null ? undefined : predicate(scope);
}

/** Products: their own column. */
export function productsInScope(scope: AppScope): SQL | undefined {
  return scoped(scope, (app) => eq(products.app, app));
}

/** Prices: their product's. */
export function pricesInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) =>
      sql`exists (select 1 from products scope_p where scope_p.id = ${prices.productId} and scope_p.app = ${app})`,
  );
}

/** Credit types: their own column. */
export function creditTypesInScope(scope: AppScope): SQL | undefined {
  return scoped(scope, (app) => eq(creditTypes.app, app));
}

/** Credit grants: their credit type's. */
export function creditGrantsInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) =>
      sql`exists (select 1 from credit_types scope_t where scope_t.id = ${creditGrants.creditTypeId} and scope_t.app = ${app})`,
  );
}

/** Credit balance transactions (the ledger): their credit type's. */
export function creditBalanceTransactionsInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) =>
      sql`exists (select 1 from credit_types scope_t where scope_t.id = ${creditBalanceTransactions.creditTypeId} and scope_t.app = ${app})`,
  );
}

/** Credit reservations: their credit type's. */
export function creditReservationsInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) =>
      sql`exists (select 1 from credit_types scope_t where scope_t.id = ${creditReservations.creditTypeId} and scope_t.app = ${app})`,
  );
}

/**
 * Entitlement features: those attached to at least one of the scope's
 * products. A bundle's feature (Mention Plus granted by Oxy One) is attached
 * to the bundle's product AND the app's own, so the app sees it however the
 * person got it (ADR 0027 D2: "features its products or a bundle grant").
 */
export function featuresInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) =>
      sql`exists (select 1 from product_features scope_pf join products scope_p on scope_p.id = scope_pf.product_id where scope_pf.feature_id = ${entitlementFeatures.id} and scope_p.app = ${app})`,
  );
}

/**
 * Subscriptions: every live item's product is the scope's (and there is one).
 * A subscription mixing two scopes' prices is neither's: only the merchant's
 * own credential and Orbit see it.
 */
export function subscriptionsInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) => sql`exists (
      select 1 from subscription_items scope_si
      join prices scope_pr on scope_pr.id = scope_si.price_id
      join products scope_p on scope_p.id = scope_pr.product_id
      where scope_si.subscription_id = ${subscriptions.id} and scope_si.deleted_at is null and scope_p.app = ${app}
    ) and not exists (
      select 1 from subscription_items scope_si
      join prices scope_pr on scope_pr.id = scope_si.price_id
      join products scope_p on scope_p.id = scope_pr.product_id
      where scope_si.subscription_id = ${subscriptions.id} and scope_si.deleted_at is null and scope_p.app is distinct from ${app}
    )`,
  );
}

/**
 * Invoices: every line with a price is the scope's product's (and there is
 * one). A line without a price (an amount, an applied credit) decides nothing.
 */
export function invoicesInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) => sql`exists (
      select 1 from invoice_line_items scope_l
      join prices scope_pr on scope_pr.id = scope_l.price_id
      join products scope_p on scope_p.id = scope_pr.product_id
      where scope_l.invoice_id = ${invoices.id} and scope_p.app = ${app}
    ) and not exists (
      select 1 from invoice_line_items scope_l
      join prices scope_pr on scope_pr.id = scope_l.price_id
      join products scope_p on scope_p.id = scope_pr.product_id
      where scope_l.invoice_id = ${invoices.id} and scope_p.app is distinct from ${app}
    )`,
  );
}

/**
 * Checkout Sessions: every line is a catalog product of the scope (and there
 * is one). A line with no catalog product (`product_data`, a contribution) is
 * outside every scope, so a session carrying one is too.
 */
export function checkoutSessionsInScope(scope: AppScope): SQL | undefined {
  return scoped(
    scope,
    (app) => sql`exists (
      select 1 from checkout_session_line_items scope_l
      join products scope_p on scope_p.id = scope_l.product_id
      where scope_l.session_id = ${checkoutSessions.id} and scope_p.app = ${app}
    ) and not exists (
      select 1 from checkout_session_line_items scope_l
      left join products scope_p on scope_p.id = scope_l.product_id
      where scope_l.session_id = ${checkoutSessions.id} and scope_p.app is distinct from ${app}
    )`,
  );
}

/**
 * Whether one row (by INTERNAL id) is visible in the scope — a retrieve's
 * check, with the same predicate its list ANDs in.
 */
export async function rowInScope(
  db: DatabaseOrTransaction,
  table: PgTable,
  id: AnyPgColumn,
  rowId: string,
  predicate: SQL | undefined,
): Promise<boolean> {
  if (predicate === undefined) return true;
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(table)
    .where(and(eq(id, rowId), predicate))
    .limit(1);
  return row !== undefined;
}
