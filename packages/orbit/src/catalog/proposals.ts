import {
  type CatalogChangeProposal,
  type Price,
  RECURRING_INTERVALS,
  type RecurringInterval,
} from '@peable.to/shared-types';
import { describeTerms } from '../billing/featureAttach';
import { t } from '../i18n';
import { formatPriceLabel } from './productForm';

/**
 * Catalog review in Orbit (ADR 0027 D11): on a merchant whose billing settings
 * require it, a catalog write answers 202 with a proposal instead of the
 * object, and a SECOND owner or admin approves it. The gateway decides all of
 * it; this only reads its answers and says them in words.
 */

/** Whether a catalog write's answer is a proposal waiting for approval, not the object. */
export function isProposal(answer: unknown): answer is CatalogChangeProposal {
  return (
    typeof answer === 'object' &&
    answer !== null &&
    (answer as { object?: unknown }).object === 'catalog_change_proposal'
  );
}

/**
 * Why `userId` cannot approve `proposal` — `own` (the gateway refuses the
 * proposer's approval) or `permission` (deciding needs `money`) — or `null`
 * when they can. Rejecting needs only the permission: a proposer may
 * withdraw their own.
 */
export function approvalBlock(
  proposal: Pick<CatalogChangeProposal, 'proposed_by'>,
  userId: string | null,
  canDecide: boolean,
): 'own' | 'permission' | null {
  if (!canDecide) return 'permission';
  if (userId !== null && proposal.proposed_by === userId) return 'own';
  return null;
}

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** A proposed attachment's `duration`, when the frozen request carries a well-formed one. */
function durationOf(
  value: unknown,
): { interval: RecurringInterval; interval_count?: number } | null {
  if (typeof value !== 'object' || value === null) return null;
  const { interval, interval_count } = value as { interval?: unknown; interval_count?: unknown };
  if (!RECURRING_INTERVALS.includes(interval as RecurringInterval)) return null;
  return {
    interval: interval as RecurringInterval,
    ...(typeof interval_count === 'number' ? { interval_count } : {}),
  };
}

/** A proposed price, as the price list reads it: `4.99 EUR / month`. */
function proposedPriceLabel(request: Record<string, unknown>): string {
  const recurring = request.recurring as
    | { interval?: unknown; interval_count?: unknown }
    | undefined;
  const source = {
    unit_amount: text(request.unit_amount),
    currency: (text(request.currency) ?? '').toUpperCase(),
    billing_scheme: request.billing_scheme === 'tiered' ? 'tiered' : 'per_unit',
    tiers_mode: text(request.tiers_mode),
    recurring:
      recurring && typeof recurring.interval === 'string'
        ? {
            interval: recurring.interval,
            interval_count:
              typeof recurring.interval_count === 'number' ? recurring.interval_count : 1,
          }
        : null,
  } as Pick<Price, 'unit_amount' | 'currency' | 'recurring' | 'billing_scheme' | 'tiers_mode'>;
  return formatPriceLabel(source);
}

function lookupKeyPart(request: Record<string, unknown>): string | null {
  if (!('lookup_key' in request)) return null;
  const key = text(request.lookup_key);
  if (!key) return t('catalogReview.change.lookupKeyCleared');
  return request.transfer_lookup_key === true
    ? t('catalogReview.change.lookupKeyMoved', { key })
    : t('catalogReview.change.lookupKey', { key });
}

/** One line saying what a proposal does, from its frozen request. */
export function describeProposal(
  proposal: Pick<CatalogChangeProposal, 'kind' | 'target' | 'request'>,
): string {
  const { request } = proposal;
  const target = proposal.target ?? '';
  switch (proposal.kind) {
    case 'create_price': {
      const parts = [
        t('catalogReview.change.newPrice', { price: proposedPriceLabel(request), product: target }),
      ];
      const key = lookupKeyPart(request);
      if (key) parts.push(key);
      if (request.active === false) parts.push(t('catalogReview.change.createdArchived'));
      return parts.join(' · ');
    }
    case 'update_price': {
      const parts: string[] = [];
      if (request.active === false) parts.push(t('catalogReview.change.archive'));
      if (request.active === true) parts.push(t('catalogReview.change.unarchive'));
      const key = lookupKeyPart(request);
      if (key) parts.push(key);
      const tax = text(request.tax_behavior);
      if (tax) parts.push(t(`price.tax.${tax}`).toLowerCase());
      return t('catalogReview.change.price', { price: target, changes: parts.join(', ') });
    }
    case 'update_product': {
      const parts: string[] = [];
      if (request.active === false) parts.push(t('catalogReview.change.archive'));
      if (request.active === true) parts.push(t('catalogReview.change.unarchive'));
      if ('default_price' in request) {
        const price = text(request.default_price);
        parts.push(
          price
            ? t('catalogReview.change.defaultPrice', { price })
            : t('catalogReview.change.defaultPriceCleared'),
        );
      }
      return t('catalogReview.change.product', { product: target, changes: parts.join(', ') });
    }
    case 'attach_feature': {
      const terms = describeTerms({
        value: text(request.value),
        duration: durationOf(request.duration),
      });
      return t(terms ? 'catalogReview.change.attachTerms' : 'catalogReview.change.attach', {
        feature: text(request.entitlement_feature) ?? '',
        product: target,
        ...(terms ? { terms } : {}),
      });
    }
    case 'detach_feature':
      return t('catalogReview.change.detach', {
        attachment: text(request.product_feature) ?? '',
        product: target,
      });
    case 'update_feature':
      return t(
        request.active === false
          ? 'catalogReview.change.archiveFeature'
          : 'catalogReview.change.unarchiveFeature',
        { feature: target },
      );
    case 'update_billing_settings':
      return t('catalogReview.change.reviewOff');
  }
}
