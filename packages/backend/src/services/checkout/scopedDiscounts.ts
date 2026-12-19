/**
 * Discounts on an app scope's order (ADR 0027 D2; coordinator decision,
 * 2026-12-19): in a checkout whose products all belong to ONE app scope, only
 * a coupon limited to that scope's products is valid. A merchant-wide coupon
 * (no `applies_to`), or one that also names another scope's product, is
 * refused there, so one app turning on `allow_promotion_codes` never accepts
 * the codes the Oxy merchant made for another app or for everything.
 *
 * A session's scope follows from its lines' products (`products.app`), as
 * every scoped object's does (`lib/appScope.ts`): a session whose catalog
 * lines are all one scope's is that scope's, whoever created it. A session
 * with no scoped product, or mixing scopes, is no scope's and keeps today's
 * rules.
 */
import { inArray } from 'drizzle-orm';
import type { CouponRow } from '../../db/catalog/couponRepository';
import type { DatabaseOrTransaction } from '../../db/postgres';
import { products } from '../../db/schema';
import { invalid } from './errors';

/** The one app scope every line's product belongs to, or `null`. */
export async function checkoutScopeOf(
  db: DatabaseOrTransaction,
  productIds: readonly (string | null)[],
): Promise<string | null> {
  if (productIds.length === 0 || productIds.some((id) => id === null)) return null;
  const rows = await db
    .select({ app: products.app })
    .from(products)
    .where(inArray(products.id, [...new Set(productIds as string[])]));
  const apps = new Set(rows.map((row) => row.app));
  if (apps.size !== 1) return null;
  const [app] = [...apps];
  return app ?? null;
}

/**
 * Refuse a coupon that is not limited to `scope`'s products. `param` names
 * where the payer or caller gave it; the answer is the same as an unknown
 * code's, so a scope learns nothing about another scope's codes.
 */
export async function assertCouponFitsScope(
  db: DatabaseOrTransaction,
  scope: string | null,
  coupon: CouponRow,
  param: string,
  code: 'promotion_code_invalid' | 'coupon_not_applicable',
): Promise<void> {
  if (scope === null) return;
  const limitedTo = coupon.appliesToProductIds ?? [];
  if (limitedTo.length > 0) {
    const rows = await db
      .select({ app: products.app })
      .from(products)
      .where(inArray(products.id, limitedTo));
    if (rows.length === limitedTo.length && rows.every((row) => row.app === scope)) return;
  }
  throw invalid(
    code,
    code === 'promotion_code_invalid'
      ? 'this code is not valid'
      : 'this coupon does not apply to this order',
    param,
  );
}
