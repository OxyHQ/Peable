import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type { MerchantRow } from '../db/merchants/merchantRepository';
import { CatalogError } from '../services/catalog/catalogService';
import type { CatalogActor } from '../services/catalog/catalogReview';
import { CheckoutError, sendCheckoutError } from '../services/checkout/errors';
import {
  requireAuthenticated,
  requireAuthenticatedInAppScope,
  sendError,
  wrap,
  requireScope,
} from '../lib/http';
import type { AppScope } from '../lib/appScope';
import { requestIdOf } from '../lib/requestId';
import { BillingEngineError } from '../services/billingEngine/errors';
import { StaleTransitionError } from '../services/billingEngine/transitions';
import { RadarError } from '../services/radar/errors';
import { idempotent } from '../lib/idempotency';
import type { QuerySurface } from '../lib/list';
import { requestContextMiddleware } from '../lib/requestContext';
import { resolveMerchant, resolveScopedMerchant } from './paymentIntents';
import type { DashboardAction } from '@peable.to/contracts/vocabulary';
import type { DashboardGate } from './dashboardAccess';

/**
 * The catalog's routes (ADR 0018) as DATA: each resource file lists its
 * routes once, as cores taking the merchant, and this module mounts that list
 * twice — on the service-authed `/v1/<resource>` surface and on Orbit's
 * `/v1/dashboard/applications/:applicationId/<resource>` — so the two can
 * never validate, write or answer differently.
 */

/**
 * A route's core. `actor` is who asks: the service credential on `/v1/*`, the
 * signed-in person on the dashboard — what the catalog review decides by
 * (`services/catalog/catalogReview.ts`, ADR 0027 D11).
 */
export type CatalogCore = (
  req: Request,
  res: Response,
  merchant: MerchantRow,
  surface: QuerySurface,
  actor: CatalogActor,
  /**
   * The app scope the request is confined to (ADR 0027 D2, `lib/appScope.ts`):
   * non-null only on a route marked {@link CatalogRoute.appScope}, for a
   * first-party app's request on the Oxy merchant. `null` on the dashboard.
   */
  scope: AppScope,
) => Promise<void>;

export interface CatalogRoute {
  readonly method: 'get' | 'post' | 'delete';
  /** Relative to `/v1` (service) or the dashboard base: `/products/:id`. */
  readonly path: string;
  readonly core: CatalogCore;
  /**
   * `'confined'`: the core confines a caller in an app scope to it (ADR 0027
   * D2) — it reads `scope` and shows or touches nothing outside. Absent, a
   * scoped caller is refused (403 `app_scope_forbidden`) before the core runs.
   * `appScopeCoverage.test.ts` lists every confined route and how.
   */
  readonly appScope?: 'confined';
}

/**
 * The ADR 0014 answer for a {@link CatalogError} or a billing engine refusal
 * ({@link BillingEngineError}, ADR 0018); anything else is rethrown.
 */
export function sendCatalogError(res: Response, error: unknown): void {
  // Checkout's routes (sessions, payment links, branding) ride the same mount.
  if (error instanceof CheckoutError) {
    sendCheckoutError(res, error);
    return;
  }
  if (error instanceof BillingEngineError) {
    res.status(error.status).json({
      error: {
        type: error.type,
        code: error.code,
        ...(error.param ? { param: error.param } : {}),
        message: error.message,
        ...error.extra,
        request_id: requestIdOf(res) ?? null,
      },
    });
    return;
  }
  if (error instanceof RadarError) {
    sendError(
      res,
      error.status,
      error.status >= 500 ? 'api_error' : 'invalid_request_error',
      error.message,
      error.code ?? undefined,
      error.param,
    );
    return;
  }
  if (error instanceof StaleTransitionError) {
    sendError(res, 409, 'invalid_request_error', error.message, 'resource_conflict');
    return;
  }
  if (!(error instanceof CatalogError)) throw error;
  sendError(
    res,
    error.status,
    error.status === 403 ? 'permission_error' : 'invalid_request_error',
    error.message,
    error.code,
    error.param,
  );
}

/** Run a core, answering a {@link CatalogError} as its envelope. */
async function run(
  core: CatalogCore,
  req: Request,
  res: Response,
  merchant: MerchantRow,
  surface: QuerySurface,
  actor: CatalogActor,
  scope: AppScope,
): Promise<void> {
  try {
    await core(req, res, merchant, surface, actor, scope);
  } catch (error) {
    sendCatalogError(res, error);
  }
}

const API_ACTOR: CatalogActor = { kind: 'api' };

/**
 * Mount on the merchant API. Reads need `payments:read`; writes
 * `payments:write`, every `POST` behind the generic idempotency layer (which
 * also opens the request context an event records), every `DELETE` behind the
 * request context alone.
 */
export function createCatalogApiRouter(
  routes: readonly CatalogRoute[],
  deps: { requireMerchant: RequestHandler },
): Router {
  const router = Router();
  for (const route of routes) {
    const confined = route.appScope === 'confined';
    // A route that does not confine a scope refuses a scoped caller in its
    // authentication, before anything else runs.
    const auth = (scope: 'payments:read' | 'payments:write') => [
      deps.requireMerchant,
      confined ? requireAuthenticatedInAppScope : requireAuthenticated,
      requireScope(scope),
    ];
    const handler = wrap(async (req, res) => {
      if (!confined) {
        const merchant = await resolveMerchant(req, res);
        if (!merchant) return;
        await run(route.core, req, res, merchant, 'api', API_ACTOR, null);
        return;
      }
      const resolved = await resolveScopedMerchant(req, res);
      if (!resolved) return;
      await run(route.core, req, res, resolved.merchant, 'api', API_ACTOR, resolved.scope);
    });
    const path = `/v1${route.path}`;
    if (route.method === 'get') router.get(path, ...auth('payments:read'), handler);
    else if (route.method === 'post') {
      router.post(path, ...auth('payments:write'), idempotent, handler);
    } else router.delete(path, ...auth('payments:write'), requestContextMiddleware, handler);
  }
  return router;
}

/**
 * Mount on Orbit's dashboard router behind its gate: a GET needs `read`, every
 * other method the list's `write` action (`DASHBOARD_PERMISSIONS`). Every
 * write opens the request context.
 */
export function mountCatalogDashboardRoutes(
  router: Router,
  routes: readonly CatalogRoute[],
  deps: {
    readonly base: string;
    readonly requireOxyUser: RequestHandler;
    readonly gate: DashboardGate;
    readonly write: DashboardAction;
  },
): void {
  for (const route of routes) {
    const path = `${deps.base}${route.path}`;
    const handler = deps.gate(
      route.method === 'get' ? 'read' : deps.write,
      (req, res, merchant, granted) =>
        run(
          route.core,
          req,
          res,
          merchant,
          'dashboard',
          { kind: 'person', userId: granted.userId },
          null,
        ),
    );
    if (route.method === 'get') router.get(path, deps.requireOxyUser, handler);
    else if (route.method === 'post') {
      router.post(path, deps.requireOxyUser, requestContextMiddleware, handler);
    } else router.delete(path, deps.requireOxyUser, requestContextMiddleware, handler);
  }
}
