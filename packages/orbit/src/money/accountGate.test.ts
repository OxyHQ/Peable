import { describe, expect, it } from 'bun:test';
import { noAccountView } from './accountGate';

describe('noAccountView', () => {
  it('never asks a first-party merchant to open or verify an account', () => {
    expect(noAccountView({ first_party: true })).toBe('first_party');
  });

  it('still asks a third-party merchant to open its account', () => {
    expect(noAccountView({ first_party: false })).toBe('create');
  });
});
