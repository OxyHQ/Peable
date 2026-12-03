import type { Request, RequestHandler } from 'express';
import { type Options, rateLimit } from 'express-rate-limit';
import { payerNetworkKey } from './faircoinPayerLimit';
import { sendError } from './http';

/**
 * The bound on the anonymous payer routes of ONE checkout session:
 * `GET /v1/checkout_sessions/:id/public` (the read the embedded sheet re-polls
 * every 3 seconds and the hosted page every 15), and the writes beside it,
 * `POST …/public` (quantities, promotion code, details) and
 * `POST …/public/confirm`.
 *
 * These routes were behind the general `publicRateLimit`, 30 requests per 15
 * minutes per client. That budget exists for the routes that MINT something per
 * call (a public payment intent derives a fresh watch-only address, so an
 * unthrottled caller could churn `Merchant.nextDerivationIndex`). A session
 * read mints nothing and a poll is 20 requests a minute by design, so one
 * payer's sheet spent the whole budget in ninety seconds and every later read
 * and confirm answered 429 for the rest of the window. Payer routes whose cost
 * IS an address (the FairCoin confirm) keep their own bound
 * (`faircoinPayerLimit.ts`), and card confirms are bounded here per session.
 *
 * Two budgets, both in front of the handler and both per client network
 * ({@link payerNetworkKey}: the real client behind Cloudflare and the ALB, an
 * IPv6 host as its /56), in memory and so per task:
 *
 * - per session and direction: reads cover the sheet's poll with headroom
 *   (600 per 15 minutes against 300 for a 3-second poll), writes are things a
 *   person does (120 per 15 minutes). One session never spends another's.
 * - per client network across sessions: the bound on enumerating ids, which a
 *   per-session key cannot give. It is large enough for two or three open
 *   sheets at once and small enough to keep one address from reading the
 *   gateway flat.
 */
export const SESSION_PAYER_WINDOW_MS = 15 * 60 * 1000;
export const SESSION_PAYER_READ_MAX = 600;
export const SESSION_PAYER_WRITE_MAX = 120;
export const SESSION_PAYER_NETWORK_MAX = 1800;

const PAYER_SESSION_ROUTE = /^\/v1\/checkout_sessions\/[^/]+\/public(?:\/confirm)?$/;

/**
 * Whether the request is one of the session payer routes above. The global
 * limiter exempts them: it is one 600-request bucket per client for every
 * anonymous route, and a polling sheet is the one caller that would spend half
 * of it by being open, locking the payer out of everything else.
 */
export function isCheckoutSessionPayerRoute(req: Pick<Request, 'method' | 'path'>): boolean {
  return (req.method === 'GET' || req.method === 'POST') && PAYER_SESSION_ROUTE.test(req.path);
}

const isRead = (req: Request): boolean => req.method === 'GET';

const refuse: Options['handler'] = (_req, res) => {
  sendError(
    res,
    429,
    'rate_limit_error',
    'too many requests for this checkout — wait a moment and try again',
    'rate_limited',
  );
};

export function createCheckoutSessionPayerLimit(): RequestHandler {
  const perNetwork = rateLimit({
    windowMs: SESSION_PAYER_WINDOW_MS,
    limit: SESSION_PAYER_NETWORK_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => payerNetworkKey(req.ip ?? req.socket.remoteAddress),
    handler: refuse,
  });
  const perSession = rateLimit({
    windowMs: SESSION_PAYER_WINDOW_MS,
    limit: (req) => (isRead(req) ? SESSION_PAYER_READ_MAX : SESSION_PAYER_WRITE_MAX),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) =>
      `${req.params.id}|${isRead(req) ? 'read' : 'write'}|${payerNetworkKey(
        req.ip ?? req.socket.remoteAddress,
      )}`,
    handler: refuse,
  });
  return (req, res, next) => {
    perNetwork(req, res, (error?: unknown) => {
      if (error) next(error);
      else perSession(req, res, next);
    });
  };
}
