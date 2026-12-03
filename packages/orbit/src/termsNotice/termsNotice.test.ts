import { describe, expect, test } from 'bun:test';
import {
  createTermsNoticeApi,
  formatEffectiveDate,
  isNoticeDue,
  type TermsNotice,
} from './termsNotice';

const NOTICE: TermsNotice = {
  version: '2026-12-02',
  termsUrl: 'https://oxy.so/transparency/legal/terms/',
  privacyUrl: 'https://oxy.so/transparency/legal/privacy/',
  effectiveAt: '2027-01-02T12:00:00.000Z',
  dismissedAt: null,
  acceptedAt: null,
};
const BEFORE = Date.parse('2026-12-03T00:00:00.000Z');

function client(answer: unknown) {
  const calls: unknown[][] = [];
  const request = async (...args: unknown[]) => {
    calls.push(args);
    return answer;
  };
  return { api: createTermsNoticeApi({ request: request as never }), calls };
}

describe('the Oxy terms notice', () => {
  test('is read from Oxy, uncached', async () => {
    const { api, calls } = client({ notice: { ...NOTICE, noticedAt: '2026-12-03T12:00:00.000Z' } });
    await expect(api.get()).resolves.toEqual(NOTICE);
    expect(calls).toEqual([['GET', '/users/me/terms-notice', undefined, { cache: false }]]);
  });

  test('is dismissed by the version shown', async () => {
    const dismissedAt = '2026-12-04T09:00:00.000Z';
    const { api, calls } = client({ notice: { ...NOTICE, dismissedAt } });
    await expect(api.dismiss('2026-12-02')).resolves.toEqual({ ...NOTICE, dismissedAt });
    expect(calls).toEqual([
      ['POST', '/users/me/terms-notice/dismiss', { version: '2026-12-02' }, { cache: false }],
    ]);
  });

  test('is nothing for an account without one, or an answer it cannot read', async () => {
    for (const answer of [
      { notice: null },
      undefined,
      { notice: { ...NOTICE, effectiveAt: 'soon' } },
      { notice: { ...NOTICE, termsUrl: 'javascript:alert(1)' } },
    ]) {
      await expect(client(answer).api.get()).resolves.toBeNull();
    }
  });

  test('is due until it is closed, accepted or in force', () => {
    expect(isNoticeDue(NOTICE, BEFORE)).toBe(true);
    expect(isNoticeDue(null, BEFORE)).toBe(false);
    expect(isNoticeDue({ ...NOTICE, dismissedAt: '2026-12-03T00:00:00.000Z' }, BEFORE)).toBe(false);
    expect(isNoticeDue({ ...NOTICE, acceptedAt: '2026-12-03T00:00:00.000Z' }, BEFORE)).toBe(false);
    expect(isNoticeDue(NOTICE, Date.parse(NOTICE.effectiveAt))).toBe(false);
  });

  test('writes the effective date in the language asked for', () => {
    expect(formatEffectiveDate(NOTICE, 'en')).toBe('January 2, 2027');
    expect(formatEffectiveDate(NOTICE, 'es')).toBe('2 de enero de 2027');
  });
});
