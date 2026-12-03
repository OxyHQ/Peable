import type { OxyServices } from '@oxy.so/core';

/**
 * Oxy's advance notice of a Terms & Privacy Policy change. Oxy keeps it, one
 * per account for every Oxy app: when the person was told, from when the new
 * documents apply to them and whether they closed the banner. Peable stores
 * none of it and emails nobody about it.
 *
 * The routes are the ones `oxy.termsNotice` of a later `@oxy.so/core` calls, with
 * its wire shape in `@oxy.so/contracts`. The versions Orbit is on have neither,
 * so they are reached with the client's own `request` and read here; replace
 * both with the SDK's when the Oxy packages are upgraded.
 */
const TERMS_NOTICE_PATH = '/users/me/terms-notice';

export interface TermsNotice {
  version: string;
  termsUrl: string;
  privacyUrl: string;
  /** From when the version applies to this account (ISO instant). */
  effectiveAt: string;
  dismissedAt: string | null;
  /** Set when the account accepted the version at sign-up. */
  acceptedAt: string | null;
}

const isInstant = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value));

const isLink = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('https://');

/** `{ notice }` as Oxy answers it, or `null` for no notice and for anything unreadable. */
function parseTermsNotice(body: unknown): TermsNotice | null {
  const notice = (body as { notice?: Record<string, unknown> | null } | null | undefined)?.notice;
  if (!notice) return null;
  const { version, termsUrl, privacyUrl, effectiveAt, dismissedAt, acceptedAt } = notice;
  if (typeof version !== 'string' || !isLink(termsUrl) || !isLink(privacyUrl)) return null;
  if (!isInstant(effectiveAt)) return null;
  return {
    version,
    termsUrl,
    privacyUrl,
    effectiveAt,
    dismissedAt: isInstant(dismissedAt) ? dismissedAt : null,
    acceptedAt: isInstant(acceptedAt) ? acceptedAt : null,
  };
}

/** Whether the banner is owed: not closed, not accepted, and not yet in force. */
export function isNoticeDue(notice: TermsNotice | null, now: number = Date.now()): boolean {
  if (!notice || notice.dismissedAt || notice.acceptedAt) return false;
  return Date.parse(notice.effectiveAt) > now;
}

/** The effective date written out in the person's language ("2 January 2027"). */
export function formatEffectiveDate(notice: TermsNotice, locale: string): string {
  return new Date(notice.effectiveAt).toLocaleDateString(locale, { dateStyle: 'long' });
}

export function createTermsNoticeApi(client: Pick<OxyServices, 'request'>) {
  return {
    /** The signed-in account's notice. The first read is what gives the notice. */
    async get(): Promise<TermsNotice | null> {
      const body = await client.request('GET', TERMS_NOTICE_PATH, undefined, { cache: false });
      return parseTermsNotice(body);
    },
    /** Close the banner for `version`, on this account and so in every Oxy app. */
    async dismiss(version: string): Promise<TermsNotice | null> {
      const body = await client.request(
        'POST',
        `${TERMS_NOTICE_PATH}/dismiss`,
        { version },
        { cache: false },
      );
      return parseTermsNotice(body);
    },
  };
}
