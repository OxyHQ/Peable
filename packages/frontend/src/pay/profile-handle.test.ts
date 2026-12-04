import { test, expect } from 'bun:test';
import { parseProfileHandle } from './profile-handle';

test('reads the handle out of an @-prefixed segment', () => {
  expect(parseProfileHandle('@john')).toBe('john');
  expect(parseProfileHandle('@Nate_99')).toBe('Nate_99');
  expect(parseProfileHandle('@a-b-c')).toBe('a-b-c');
});

test('rejects every single-segment path that is not an @handle', () => {
  // This route is the app's catch-all for unknown one-segment URLs, so each of
  // these must 404 locally instead of asking Oxy about a user by that name.
  for (const segment of ['chain', 'typo', '', '@', '@ab', 'john']) {
    expect(parseProfileHandle(segment)).toBeNull();
  }
});

test('rejects handles Oxy itself could never issue', () => {
  expect(parseProfileHandle(`@${'x'.repeat(31)}`)).toBeNull();
  expect(parseProfileHandle('@has space')).toBeNull();
  expect(parseProfileHandle('@has/slash')).toBeNull();
  expect(parseProfileHandle('@emoji😀name')).toBeNull();
});

test('handles a missing or repeated segment', () => {
  expect(parseProfileHandle(undefined)).toBeNull();
  // expo-router hands a repeated param through as an array.
  expect(parseProfileHandle(['@john', '@jane'])).toBe('john');
  expect(parseProfileHandle([])).toBeNull();
});
