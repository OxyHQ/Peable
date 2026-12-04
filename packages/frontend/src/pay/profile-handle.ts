/**
 * Which URL segments are `/@username` profiles. Read by the profile screen and by
 * the Worker, which answers every other unknown path with a 404
 * (`worker/seo.ts`), so it imports nothing a Worker cannot run.
 */

import { checkContract, usernameCheck } from '@oxy.so/contracts/client';

/**
 * Read the Oxy handle out of the route's `[username]` segment.
 *
 * expo-router hands the WHOLE segment through, `@` included, so `/@john`
 * arrives as `"@john"`. The `@` is what tells a profile URL apart from every
 * other unknown single-segment path that this root-level dynamic route also
 * matches: without the check, `/typo` would query the Oxy identity API for a
 * user named "typo" instead of rendering the app's 404. `usernameCheck` is
 * Oxy's own rule (`@oxy.so/contracts`), so anything this accepts is a handle the
 * identity API can actually be asked about, and everything else 404s locally
 * without a round trip.
 */
export function parseProfileHandle(segment: string | string[] | undefined): string | null {
  const raw = Array.isArray(segment) ? segment[0] : segment;
  if (typeof raw !== 'string' || !raw.startsWith('@')) return null;
  const handle = raw.slice(1);
  return checkContract(usernameCheck, handle) === null ? null : handle;
}
