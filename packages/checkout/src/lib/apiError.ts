// The gateway's refusals (ADR 0014 envelopes, mapped by the SDK into
// `PeableError`s) as this app shows them: a message, and the field it is about.
import type { Translate } from '../i18n';

export interface FieldError {
  /** The field, dotted (`customer_details.email`, `line_items.0.quantity`), or `null`. */
  readonly param: string | null;
  readonly message: string;
}

/**
 * `customer_details[address][line1]` and `customer_details.address.line1` are
 * one field. The gateway names params in bracket notation; this app keys its
 * fields dotted.
 */
export function normalizeParam(param: string): string {
  return param.replace(/\[([^\]]*)\]/g, '.$1').replace(/^\./, '');
}

/** What an error is, read off whatever the SDK threw. */
function describe(error: unknown): { code?: string; status?: number; param?: string } {
  if (typeof error !== 'object' || error === null) return {};
  const { code, status, statusCode, param } = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    param?: unknown;
  };
  const httpStatus = statusCode ?? status;
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof httpStatus === 'number' ? { status: httpStatus } : {}),
    ...(typeof param === 'string' && param.length > 0 ? { param } : {}),
  };
}

/**
 * The payer's message for an error, in their language: chosen by its `code`,
 * never by the server's English `message`, which may be a provider's or an
 * internal one. Only an error about a FIELD (it names a `param`) keeps the
 * gateway's own words, because those say what to change in that field.
 */
export function payerMessageOf(error: unknown, fallback: string, t: Translate): string | null {
  const { code, status, param } = describe(error);
  if (isRateLimited(code, status)) return t('errRateLimited');
  if (status === undefined) return t('errOffline');
  switch (code) {
    case 'checkout_session_changed':
    case 'checkout_session_locked':
    case 'checkout_session_not_open':
      return t('errSessionChanged');
    case 'checkout_session_expired':
      return t('sessionExpiredBody');
    case 'payment_link_inactive':
      return t('linkInactive');
    case 'tax_calculation_failed':
      return param?.startsWith('customer_details') ? t('taxNeedsAddress') : t('taxFailed');
    // The merchant does not sell where the payer is (ADR 0027 D9): shown at the
    // country field it names, in the payer's language.
    case 'tax_registration_required':
      return t('taxRegistrationRequired');
    default:
      return param ? null : fallback;
  }
}

export function fieldErrorOf(error: unknown, fallback: string, t?: Translate): FieldError {
  const { param } = describe(error);
  const localized = t ? payerMessageOf(error, fallback, t) : null;
  if (localized !== null) {
    return { param: param ? normalizeParam(param) : null, message: localized };
  }
  if (error instanceof Error) {
    return { param: param ? normalizeParam(param) : null, message: error.message || fallback };
  }
  return { param: null, message: fallback };
}

function isRateLimited(code?: string, status?: number): boolean {
  return status === 429 || code === 'rate_limit' || code === 'rate_limited';
}

export type LoadFailure = 'rate_limited' | 'load_failed';

export function loadFailureOf(error: unknown): LoadFailure {
  const { code, status } = describe(error);
  return isRateLimited(code, status) ? 'rate_limited' : 'load_failed';
}

export function failureText(error: unknown, fallback: string, t: Translate): string {
  return payerMessageOf(error, fallback, t) ?? fallback;
}
