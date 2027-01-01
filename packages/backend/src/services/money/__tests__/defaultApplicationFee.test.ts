import { describe, expect, test } from 'bun:test';
import { defaultApplicationFee } from '../defaultApplicationFee';

describe("Peable's default application fee (ADR 0015 §3)", () => {
  test('is 2% of the amount, rounded half up in base units', () => {
    expect(defaultApplicationFee('10000')).toBe('200');
    expect(defaultApplicationFee('5025')).toBe('101'); // 100.5
    expect(defaultApplicationFee('5024')).toBe('100'); // 100.48
    expect(defaultApplicationFee('25')).toBe('1'); // 0.5
    expect(defaultApplicationFee(5000n)).toBe('100');
  });

  test('is null when it rounds to zero: no fee is sent', () => {
    expect(defaultApplicationFee('0')).toBeNull();
    expect(defaultApplicationFee('24')).toBeNull(); // 0.48
  });

  test('stays exact beyond the float range', () => {
    expect(defaultApplicationFee('90071992547409930000')).toBe('1801439850948198600');
  });
});
