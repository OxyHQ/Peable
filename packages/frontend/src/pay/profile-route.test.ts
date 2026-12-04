import { test, expect } from 'bun:test';
import { SOCIAL_PAY_NETWORK } from './social-network';
import { parseProfileHandle } from './profile-handle';
import { decideProfilePayAction, buildProfileUrl } from './profile-route';

const READY = {
  isWeb: false,
  isAuthResolved: true,
  isAuthenticated: true,
  isSelf: false,
  walletInitialized: true,
  network: 'mainnet',
} as const;

test('offers the send action only when every precondition holds', () => {
  expect(decideProfilePayAction(READY)).toEqual({ kind: 'send' });
});

test('web never reaches the send action, signed in or not', () => {
  // The wallet seed derives from an on-device key a browser cannot hold, so
  // signing in changes nothing — a browser visitor is never asked to.
  expect(decideProfilePayAction({ ...READY, isWeb: true })).toEqual({ kind: 'web' });
  expect(
    decideProfilePayAction({
      ...READY,
      isWeb: true,
      isAuthenticated: false,
      walletInitialized: false,
    }),
  ).toEqual({ kind: 'web' });
});

test('never offers to pay yourself — the gateway rejects it with a 400', () => {
  expect(decideProfilePayAction({ ...READY, isSelf: true })).toEqual({ kind: 'self' });
  // True in a browser too, where no wallet could exist.
  expect(decideProfilePayAction({ ...READY, isSelf: true, isWeb: true })).toEqual({
    kind: 'self',
  });
  // …and on testnet, where the send action is blocked for a different reason.
  expect(decideProfilePayAction({ ...READY, isSelf: true, network: 'testnet' })).toEqual({
    kind: 'self',
  });
});

test("a signed-out viewer is never 'self', whatever the id comparison says", () => {
  expect(decideProfilePayAction({ ...READY, isAuthenticated: false, isSelf: true })).toEqual({
    kind: 'signin',
  });
});

test('waits for Oxy auth to resolve before showing a CTA', () => {
  expect(
    decideProfilePayAction({ ...READY, isAuthResolved: false, isAuthenticated: false }),
  ).toEqual({ kind: 'loading' });
});

test('asks a signed-out native payer to sign in', () => {
  expect(decideProfilePayAction({ ...READY, isAuthenticated: false })).toEqual({
    kind: 'signin',
  });
});

test('reports a signed-in payer with no derived wallet', () => {
  expect(decideProfilePayAction({ ...READY, walletInitialized: false })).toEqual({
    kind: 'wallet-not-ready',
  });
});

test('blocks the send action on a network social payments do not run on', () => {
  // Social payments run on mainnet since 2026-11-07 (ADR 0002, "Opening"); a
  // testnet wallet would pay an address the gateway never handed out there.
  expect(decideProfilePayAction({ ...READY, network: 'testnet' })).toEqual({
    kind: 'wrong-network',
  });
});

/**
 * The gate and the read-only history must name the SAME network.
 *
 * They did not: this gate hard-coded `"testnet"` while `ReadOnlyWalletView`
 * took the wallet store's network — which on web is the store's DEFAULT
 * (`mainnet`), because no wallet initializes on that surface at all. So the app
 * could only create social payments on one network and only ever asked about
 * the other, and every web visitor saw an empty history that looked exactly
 * like never having been paid. Nothing errored and nothing logged.
 *
 * Both now read `SOCIAL_PAY_NETWORK`, and this is what keeps that true: the
 * gate must permit sending on precisely the network the history is read from.
 */
test('permits sending on exactly the network the read-only history asks about', () => {
  expect(decideProfilePayAction({ ...READY, network: SOCIAL_PAY_NETWORK })).toEqual({
    kind: 'send',
  });
});

test('a signed-out wallet on the other network still reads as sign-in, not a network warning', () => {
  expect(decideProfilePayAction({ ...READY, network: 'testnet', isAuthenticated: false })).toEqual({
    kind: 'signin',
  });
});

test('builds the shareable profile link from the bare handle', () => {
  expect(buildProfileUrl('john')).toBe('https://peable.to/@john');
  expect(buildProfileUrl('Nate_99')).toBe('https://peable.to/@Nate_99');
});

test('round-trips with parseProfileHandle', () => {
  // The two are the only places that know the URL shape, so what one builds
  // the other must read back — otherwise a scanned QR lands on a 404.
  const handle = 'john';
  const path = new URL(buildProfileUrl(handle)).pathname.slice(1);
  expect(parseProfileHandle(path)).toBe(handle);
});
