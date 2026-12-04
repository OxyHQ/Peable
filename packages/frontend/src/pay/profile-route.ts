/**
 * The public `/@username` profile route (`peable.to/@john`) — the pure decision
 * for what its pay action may offer, and its shareable link. Which segments are
 * profiles is `profile-handle.ts`.
 *
 * Kept side-effect-free so the whole table is unit-testable without a
 * renderer, mirroring `wallet/entry-route.ts` for `app/index.tsx`.
 */

import type { NetworkType } from '@fairco.in/core';
import { PROFILE_WEB_ORIGIN } from '../config';
import { SOCIAL_PAY_NETWORK } from './social-network';

/**
 * What the profile page's pay action can honestly offer right now.
 *
 * - `loading` — Oxy auth state is still resolving; don't flash a wrong CTA.
 * - `self` — the viewer is looking at their own profile. The gateway rejects
 *   this with a 400 ("cannot pay yourself"), so the page must not offer it.
 * - `web` — the wallet is native-only by design (`wallet-store.ts` returns
 *   `"web-unsupported"`): the seed derives from an on-device Oxy identity key
 *   that does not exist in a browser. A browser visitor is never asked to
 *   sign in, because signing in would not make paying possible.
 * - `signin` — native, signed out. Paying by handle needs the payer's OWN Oxy
 *   session: `POST /v1/social/:username/next_address` is authenticated and
 *   records the sender's attribution.
 * - `wallet-not-ready` — native, signed in, but no derived wallet yet
 *   (keyless account, or the identity wallet hasn't been brought up).
 * - `wrong-network` — the wallet is on another network than the one social
 *   payments run on (`SOCIAL_PAY_NETWORK`, mainnet since 2026-11-07, ADR 0002
 *   "Opening"): the payer switches network in Settings.
 * - `send` — everything holds; route into the send flow.
 *
 * `isSelf` is only meaningful once the profile has loaded, which is also the
 * only time the page renders a CTA at all — the screen shows its own loading
 * state until then, so this never sees a not-yet-known `false`.
 */
export type ProfilePayAction =
  | { kind: 'loading' }
  | { kind: 'self' }
  | { kind: 'web' }
  | { kind: 'signin' }
  | { kind: 'wallet-not-ready' }
  | { kind: 'wrong-network' }
  | { kind: 'send' };

export function decideProfilePayAction(input: {
  isWeb: boolean;
  isAuthResolved: boolean;
  isAuthenticated: boolean;
  isSelf: boolean;
  walletInitialized: boolean;
  network: NetworkType;
}): ProfilePayAction {
  const { isWeb, isAuthResolved, isAuthenticated, isSelf, walletInitialized, network } = input;

  if (!isAuthResolved) return { kind: 'loading' };

  // Before the platform split: "this is you" is the useful answer in a browser
  // too, and it is true regardless of whether a wallet could exist there.
  if (isAuthenticated && isSelf) return { kind: 'self' };

  // A browser cannot hold the on-device identity key the wallet seed derives
  // from, so no amount of signing in changes the answer.
  if (isWeb) return { kind: 'web' };

  if (!isAuthenticated) return { kind: 'signin' };
  if (!walletInitialized) return { kind: 'wallet-not-ready' };

  // Last, so a wallet on the other network that is merely signed out still reads "sign in"
  // rather than a network warning it cannot act on.
  //
  // The constant, not the literal: `ReadOnlyWalletView` asks the gateway for
  // payments on the same network this gate lets people send on, and when the
  // two were written separately they disagreed.
  if (network !== SOCIAL_PAY_NETWORK) return { kind: 'wrong-network' };

  return { kind: 'send' };
}

/**
 * The shareable link for a handle — what `peable.to/@john` literally is.
 *
 * Built from `PROFILE_WEB_ORIGIN` rather than the current location so the same
 * string is produced on native, where there is no location to read, and in a
 * browser, where reading one would bake a preview deployment's hostname into a
 * QR someone photographs. Takes the BARE handle (no `@`) that
 * `parseProfileHandle` returns, and re-adds the prefix itself.
 */
export function buildProfileUrl(handle: string): string {
  return `${PROFILE_WEB_ORIGIN}/@${handle}`;
}
