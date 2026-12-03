import { describe, expect, it } from 'bun:test';
import type { Request } from 'express';
import { payerSignalsOf } from '../payerLocation';

function request(headers: Record<string, string>, ip: string | undefined): Request {
  return {
    ip,
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
}

describe('payerSignalsOf', () => {
  it('believes the edge’s country when it describes the address req.ip names', () => {
    expect(
      payerSignalsOf(
        request({ 'cf-ipcountry': 'es', 'cf-connecting-ip': '198.51.100.7' }, '198.51.100.7'),
      ),
    ).toEqual({ ip: '198.51.100.7', ipCountry: 'ES' });
    // An IPv4-mapped address is the same address.
    expect(
      payerSignalsOf(
        request(
          { 'cf-ipcountry': 'ES', 'cf-connecting-ip': '198.51.100.7' },
          '::ffff:198.51.100.7',
        ),
      ),
    ).toEqual({ ip: '198.51.100.7', ipCountry: 'ES' });
  });

  it('ignores a request that did not pass the edge, or whose country is no country', () => {
    expect(payerSignalsOf(request({ 'cf-ipcountry': 'ES' }, '198.51.100.7'))).toBeUndefined();
    expect(
      payerSignalsOf(
        request({ 'cf-ipcountry': 'ES', 'cf-connecting-ip': '203.0.113.9' }, '198.51.100.7'),
      ),
    ).toBeUndefined();
    for (const country of ['XX', 'T1', '', 'ESP', '1A']) {
      expect(
        payerSignalsOf(
          request({ 'cf-ipcountry': country, 'cf-connecting-ip': '198.51.100.7' }, '198.51.100.7'),
        ),
      ).toBeUndefined();
    }
    expect(payerSignalsOf(request({ 'cf-ipcountry': 'ES' }, undefined))).toBeUndefined();
  });
});
