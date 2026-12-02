import { describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { mountMerchantTerms, PEABLE_MERCHANT_TERMS_URLS } from '../connect';

describe('merchant terms', () => {
  test('links the three agreements and emits evidence only while the seller has opted in', () => {
    const window = new Window();
    const host = window.document.createElement('div');
    window.document.body.append(host);
    const terms = mountMerchantTerms(host as unknown as HTMLElement);
    const checkbox = host.querySelector('input');
    expect(checkbox?.checked).toBe(false);
    expect(terms.acceptance()).toBeUndefined();
    expect([...host.querySelectorAll('a')].map((link) => link.href)).toEqual(
      Object.values(PEABLE_MERCHANT_TERMS_URLS),
    );

    checkbox?.click();
    expect(terms.acceptance()).toMatchObject({ accepted: true, date: expect.any(Number) });
    checkbox?.click();
    expect(terms.acceptance()).toBeUndefined();
    terms.unmount();
    expect(host.children).toHaveLength(0);
  });
});
