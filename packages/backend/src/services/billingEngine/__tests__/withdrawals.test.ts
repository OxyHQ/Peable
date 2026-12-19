import { expect, test } from 'bun:test';
import { proratedWithdrawalRefund, withdrawalRefund } from '../withdrawals';

// The cases oxy pinned for Mention Plus (`mentionPlusCheckoutPolicy.test.ts`),
// so the rule moved here gives the same money back to the base unit.

test('refunds the time not yet served, rounded once in base units', () => {
  const start = new Date('2026-04-01T00:00:00Z');
  const end = new Date('2026-05-01T00:00:00Z');
  expect(proratedWithdrawalRefund(599n, start, end, start)).toBe(599n);
  expect(proratedWithdrawalRefund(599n, start, end, new Date('2026-04-04T00:00:00Z'))).toBe(539n);
  expect(proratedWithdrawalRefund(599n, start, end, end)).toBe(0n);
  expect(
    proratedWithdrawalRefund(
      5750n,
      start,
      new Date('2027-04-01T00:00:00Z'),
      new Date('2026-04-04T00:00:00Z'),
    ),
  ).toBe(5703n);
  // Before the start counts as nothing served; after the end, as all of it.
  expect(proratedWithdrawalRefund(599n, start, end, new Date('2026-03-01T00:00:00Z'))).toBe(599n);
  expect(proratedWithdrawalRefund(599n, start, end, new Date('2026-06-01T00:00:00Z'))).toBe(0n);
  // Half a base unit kept rounds up (charged), never a float.
  expect(proratedWithdrawalRefund(1n, start, end, new Date('2026-04-16T00:00:00Z'))).toBe(0n);
  expect(proratedWithdrawalRefund(10n ** 30n, start, end, start)).toBe(10n ** 30n);
});

test('charges for time served only against the payer’s immediate-performance request', () => {
  const start = new Date('2026-04-01T00:00:00Z');
  const end = new Date('2026-05-01T00:00:00Z');
  const at = new Date('2026-04-04T00:00:00Z');
  const consent = { termsVersion: 'v1', acceptedAt: start };
  expect(withdrawalRefund(599n, consent, start, end, at)).toBe(539n);
  expect(withdrawalRefund(599n, null, start, end, at)).toBe(599n);
  expect(withdrawalRefund(599n, null, start, end, end)).toBe(599n);
});

test('a period of no length is refused', () => {
  const at = new Date('2026-04-01T00:00:00Z');
  expect(() => proratedWithdrawalRefund(599n, at, at, at)).toThrow();
});
