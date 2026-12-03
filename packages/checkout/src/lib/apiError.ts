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
  const { code, statusCode, param } = error as {
    code?: unknown;
    statusCode?: unknown;
    param?: unknown;
  };
  return {
    ...(typeof code === 'string' ? { code } : {}),
    ...(typeof statusCode === 'number' ? { status: statusCode } : {}),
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
  if (status === 429 || code === 'rate_limit') return t('errRateLimited');
  if (status === undefined) return t('errOffline');
  switch (code) {
    case 'checkout_session_changed':
    case 'checkout_session_locked':
    case 'checkout_session_not_open':
      return t('errSessionChanged');
    case 'checkout_session_expired':
      return t('sessionExpiredBody');
    case 'tax_calculation_failed':
      return param?.startsWith('customer_details') ? t('taxNeedsAddress') : t('taxFailed');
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

/** How a failed page load reads: the gateway's own refusal, the rate-limit words, or the page's generic failure. */
export interface LoadFailure {
  /** The gateway's refusal text, or empty for the page's own words. */
  readonly message: string;
  readonly rateLimited: boolean;
}

/**
 * The provider's fallback text (`Peable request failed with status N`) and any
 * answer that is not a gateway refusal of a request are never shown: they are
 * for logs. A rate limit asks for the page's retry words; a 4xx refusal keeps
 * its own sentence.
 */
export function loadFailureOf(error: unknown): LoadFailure {
  const { code, status } = describe(error);
  if (status === 429 || code === 'rate_limit' || code === 'rate_limited')
    return { message: '', rateLimited: true };
  const refusal =
    error instanceof Error &&
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    !error.message.startsWith('Peable request failed with status');
  return { message: refusal ? error.message : '', rateLimited: false };
}

/** What a payer reads for a failed action, in the page's own words unless the gateway refused a field. */
export function failureText(error: unknown, fallback: string, t: Translate): string {
  // Rate limit, offline and known codes are localized; the rest is the refusal's words or the fallback.
  const localized = payerMessageOf(error, '', t);
  if (localized) return localized;
  const { message } = loadFailureOf(error);
  return message || fallback;
}
