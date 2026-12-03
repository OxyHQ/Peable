import type { Request } from 'express';
import type { PayerSignals } from '../services/checkout/tax';

/** ISO 3166-1 alpha-2 as Cloudflare writes it; `XX` (unknown) and `T1` (Tor) are not countries. */
const COUNTRY = /^[A-Z]{2}$/;
const NOT_A_COUNTRY: ReadonlySet<string> = new Set(['XX', 'T1']);

/**
 * Where the payer's connection is, as far as the edge can say.
 *
 * Cloudflare resolves `CF-IPCountry` from the connecting address and sets it on
 * every proxied request. It is only believed when it describes the same address
 * `req.ip` names (`oxyTrustProxy` makes that the real client): a request that
 * reached the origin without passing the edge carries no matching
 * `CF-Connecting-IP`. A payer can still choose their own billing country, so
 * this is corroboration for the billing address, never a replacement for it.
 */
export function payerSignalsOf(req: Request): PayerSignals | undefined {
  const ip = req.ip?.replace(/^::ffff:/i, '');
  const country = req.get('cf-ipcountry')?.trim().toUpperCase();
  if (!ip || !country || !COUNTRY.test(country) || NOT_A_COUNTRY.has(country)) return undefined;
  const connecting = req
    .get('cf-connecting-ip')
    ?.trim()
    .replace(/^::ffff:/i, '');
  if (!connecting || connecting !== ip) return undefined;
  return { ip, ipCountry: country };
}
