import type { Merchant } from '@peable.to/shared-types';

/**
 * What the Account page shows for a merchant that has no payments account of
 * its own. A first-party Oxy merchant collects through the platform: there is
 * no connected account to open or verify, so it is never offered either. Every
 * other merchant is asked to open one.
 */
export function noAccountView(merchant: Pick<Merchant, 'first_party'>): 'first_party' | 'create' {
  return merchant.first_party ? 'first_party' : 'create';
}
