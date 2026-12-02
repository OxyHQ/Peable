import { type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * The PROVIDER account a payment's direct charge lives on (`acct_…`), read in
 * the row's own statement from the payment it references — NULL for a
 * platform or destination charge.
 *
 * A child of a direct charge (a refund, a dispute) is an object on that same
 * connected account, so every provider call about it is sent there
 * (`selectStoredProvider`'s `account`). Read here, like `merchantLivemodeOf`,
 * so it is stored once — on the payment — and no copy can disagree with it.
 * A scalar subquery because the column maps it sits in are also RETURNING
 * lists, which cannot join.
 */
export function chargeProviderAccountOf(paymentIntentId: AnyPgColumn): SQL<string | null> {
  return sql<
    string | null
  >`(select ca.provider_account_id from payment_intents pi_ca join connected_accounts ca on ca.id = pi_ca.charge_account_id where pi_ca.id = ${paymentIntentId})`;
}
