import {
  type AttachProductFeatureParams,
  ENTITLEMENT_VALUE_MAX_DIGITS,
  type EntitlementFeature,
  type Price,
  type ProductFeature,
  type RecurringInterval,
} from '@peable.to/shared-types';
import { labelFor, t } from '../i18n';

/**
 * What the product page's feature attach form turns into a gateway body
 * (ADR 0027 D5). Pure, so the rules a person can get wrong are tested apart
 * from the screen; the gateway stays the judge of the rest (a duration's
 * three-year bound) and answers what it refuses with a `param`. Under catalog
 * review the body is the proposal's frozen request, value and duration
 * included.
 */

export interface AttachForm {
  /** A quantity feature's value, as typed. */
  readonly value: string;
  /** `null`: no duration (the feature is granted only while a subscription is active). */
  readonly durationInterval: RecurringInterval | null;
  /** How many intervals, as typed. */
  readonly durationCount: string;
}

export const EMPTY_ATTACH_FORM: AttachForm = {
  value: '',
  durationInterval: null,
  durationCount: '1',
};

export type AttachFormError = 'value' | 'duration';

const WHOLE_NUMBER = new RegExp(`^(0|[1-9][0-9]{0,${ENTITLEMENT_VALUE_MAX_DIGITS - 1}})$`);
const POSITIVE_COUNT = /^[1-9][0-9]{0,3}$/;

/** A quantity feature carries a value on each product that grants it. */
export function needsValue(feature: Pick<EntitlementFeature, 'value_type'>): boolean {
  return feature.value_type === 'quantity';
}

/** A duration only means something when the product sells a one-time price. */
export function sellsOneTime(prices: readonly Pick<Price, 'type' | 'active'>[]): boolean {
  return prices.some((price) => price.active && price.type === 'one_time');
}

export function buildAttachFeatureBody(
  feature: Pick<EntitlementFeature, 'id' | 'value_type'>,
  form: AttachForm,
  offersDuration: boolean,
): { body: AttachProductFeatureParams } | { error: AttachFormError } {
  const value = form.value.trim();
  if (needsValue(feature) && !WHOLE_NUMBER.test(value)) return { error: 'value' };
  let duration: AttachProductFeatureParams['duration'];
  if (offersDuration && form.durationInterval !== null) {
    const count = form.durationCount.trim();
    if (!POSITIVE_COUNT.test(count)) return { error: 'duration' };
    duration = { interval: form.durationInterval, interval_count: Number(count) };
  }
  return {
    body: {
      entitlement_feature: feature.id,
      ...(needsValue(feature) ? { value } : {}),
      ...(duration ? { duration } : {}),
    },
  };
}

/** How long a duration reads: `1 month`, `30 days`. */
export function formatDuration(duration: {
  readonly interval: RecurringInterval;
  readonly interval_count?: number | undefined;
}): string {
  const count = duration.interval_count ?? 1;
  return t('product.features.duration', {
    count,
    unit: labelFor(count === 1 ? 'price.unit.one' : 'price.unit.other', duration.interval),
  });
}

/** What an attachment grants besides the feature, as one line (empty when nothing). */
export function describeTerms(terms: {
  readonly value?: string | null | undefined;
  readonly duration?:
    | { readonly interval: RecurringInterval; readonly interval_count?: number | undefined }
    | null
    | undefined;
}): string {
  const parts: string[] = [];
  if (typeof terms.value === 'string')
    parts.push(t('product.features.value', { value: terms.value }));
  if (terms.duration) parts.push(formatDuration(terms.duration));
  return parts.join(' · ');
}

/** The attachment's own terms, as `describeTerms` reads them. */
export function attachmentTerms(row: Pick<ProductFeature, 'value' | 'duration'>): string {
  return describeTerms({ value: row.value, duration: row.duration });
}
