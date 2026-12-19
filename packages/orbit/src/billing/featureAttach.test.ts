import { afterEach, describe, expect, it } from 'bun:test';
import { FALLBACK_LOCALE, setLocale } from '../i18n';
import {
  attachmentTerms,
  buildAttachFeatureBody,
  describeTerms,
  EMPTY_ATTACH_FORM,
  needsValue,
  sellsOneTime,
} from './featureAttach';

const BOOLEAN = { id: 'feat_plus', value_type: 'boolean' as const };
const QUANTITY = { id: 'feat_seats', value_type: 'quantity' as const };

afterEach(() => setLocale(FALLBACK_LOCALE));

describe('the attach form', () => {
  it('asks for a value only for a quantity feature', () => {
    expect(needsValue(BOOLEAN)).toBe(false);
    expect(needsValue(QUANTITY)).toBe(true);
  });

  it('offers a duration only when the product sells an active one-time price', () => {
    expect(sellsOneTime([{ type: 'recurring', active: true }])).toBe(false);
    expect(sellsOneTime([{ type: 'one_time', active: false }])).toBe(false);
    expect(
      sellsOneTime([
        { type: 'recurring', active: true },
        { type: 'one_time', active: true },
      ]),
    ).toBe(true);
  });

  it('sends a boolean feature alone, whatever value was typed', () => {
    expect(buildAttachFeatureBody(BOOLEAN, { ...EMPTY_ATTACH_FORM, value: '5' }, false)).toEqual({
      body: { entitlement_feature: 'feat_plus' },
    });
  });

  it('sends a quantity feature with its whole-number value, and refuses anything else', () => {
    expect(
      buildAttachFeatureBody(QUANTITY, { ...EMPTY_ATTACH_FORM, value: ' 25 ' }, false),
    ).toEqual({
      body: { entitlement_feature: 'feat_seats', value: '25' },
    });
    expect(buildAttachFeatureBody(QUANTITY, { ...EMPTY_ATTACH_FORM, value: '0' }, false)).toEqual({
      body: { entitlement_feature: 'feat_seats', value: '0' },
    });
    for (const value of ['', '1.5', '-1', '01', '1e3', 'ten', '1234567890123456789']) {
      expect(buildAttachFeatureBody(QUANTITY, { ...EMPTY_ATTACH_FORM, value }, false)).toEqual({
        error: 'value',
      });
    }
  });

  it('sends a duration only where it is offered, with a positive whole count', () => {
    const pass = { ...EMPTY_ATTACH_FORM, durationInterval: 'day' as const, durationCount: '30' };
    expect(buildAttachFeatureBody(BOOLEAN, pass, true)).toEqual({
      body: { entitlement_feature: 'feat_plus', duration: { interval: 'day', interval_count: 30 } },
    });
    // No one-time price: a duration would mean nothing, so none is sent.
    expect(buildAttachFeatureBody(BOOLEAN, pass, false)).toEqual({
      body: { entitlement_feature: 'feat_plus' },
    });
    for (const durationCount of ['0', '', '2.5', '-3']) {
      expect(buildAttachFeatureBody(BOOLEAN, { ...pass, durationCount }, true)).toEqual({
        error: 'duration',
      });
    }
  });

  it('says an attachment’s terms in the reader’s language', () => {
    expect(describeTerms({})).toBe('');
    expect(attachmentTerms({ value: null, duration: null })).toBe('');
    expect(attachmentTerms({ value: '5', duration: { interval: 'day', interval_count: 30 } })).toBe(
      'value 5 · 30 days per purchase',
    );
    expect(describeTerms({ duration: { interval: 'month' } })).toBe('1 month per purchase');
    setLocale('es');
    expect(describeTerms({ value: '5', duration: { interval: 'week', interval_count: 2 } })).toBe(
      'valor 5 · 2 semanas por compra',
    );
  });
});
