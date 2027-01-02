import { Router } from 'express';
import type { z } from 'zod';
import type { Request, RequestHandler, Response } from 'express';
import { verifySecret } from '@oxy.so/core/server';
import {
  METADATA_LIMIT_MESSAGE,
  confirmCheckoutSessionPublicParams,
  createCheckoutSessionParams,
  expandOnlyQuery,
  expireCheckoutSessionParams,
  listCheckoutSessionLineItemsQuery,
  listCheckoutSessionsQuery,
  updateCheckoutSessionParams,
  updateCheckoutSessionPublicParams,
  withdrawParams,
} from '@peable.to/contracts';
import type { CheckoutSessionPublic } from '@peable.to/shared-types';
import { findCouponById } from '../db/catalog/couponRepository';
import { findPromotionCodeById } from '../db/catalog/promotionCodeRepository';
import { findLiveCustomerForMerchant } from '../db/customers/customerRepository';
import { findAccountByPublicId } from '../db/accounts/connectedAccountRepository';
import { findBranding } from '../db/merchants/brandingRepository';
import { findMerchantById, type MerchantRow } from '../db/merchants/merchantRepository';
import {
  type CheckoutSessionRow,
  findLineItemInSession,
  findSessionByPublicId,
  findSessionForMerchant,
  listLineItems,
  listSessionsForMerchant,
  updateSessionMetadata,
} from '../db/payments/checkoutSessionRepository';
import { findIntentById, findIntentForMerchant } from '../db/payments/paymentIntentRepository';
import { findLinkForMerchant } from '../db/payments/paymentLinkRepository';
import { getDb } from '../db/postgres';
import { createCheckoutSessionPayerLimit } from '../lib/checkoutSessionPayerLimit';
import { expandObjects, parseExpand } from '../lib/expand';
import { sendAppScopeForbidden, sendError, sendValidationError, wrap } from '../lib/http';
import { type AppScope, accountInScope, inScope } from '../lib/appScope';
import { checkoutSessionsInScope, pricesInScope, rowInScope } from '../db/appScope';
import { checkoutSessions, prices } from '../db/schema';
import { findPriceForMerchant } from '../db/catalog/priceRepository';
import { findProductForMerchant } from '../db/catalog/productRepository';
import { answerList, dashboardQuery, parseQuery, resolveListReference } from '../lib/list';
import { toPayerPaymentIntentDTO } from '../lib/serialize';
import {
  toCheckoutBranding,
  toCheckoutLineItemDTO,
  toCheckoutSessionDTO,
  toCheckoutSessionPublicDTO,
} from '../lib/serializeCheckout';
import { CheckoutError, sendCheckoutError } from '../services/checkout/errors';
import { refuseUnknownTaxCodes } from '../services/checkout/params';
import {
  type CheckoutDeps,
  confirmSessionAsPayer,
  primeSessionTax,
  faircoinAvailabilityOf,
  createCheckoutSession,
  payerMethodOf,
  expireSessionForMerchant,
  publishableKeyFor,
  providerAccountForCheckout,
  sessionForPayer,
  setupClientSecretOf,
  updateSessionAsPayer,
} from '../services/checkout/sessionService';
import { resolveMerchantDisplay } from '../services/merchantDisplay';
import { toWithdrawalDTO, withdrawCheckoutSession } from '../services/billingEngine/withdrawals';
import { type CatalogRoute, createCatalogApiRouter } from './catalogRoutes';
import { createFaircoinPayerLimit, passesLimit } from '../lib/faircoinPayerLimit';
import { payerSignalsOf } from '../lib/payerLocation';

// The contract's queries on the API; the dashboard's twin adds its environment.
const listSessionsQuery = {
  api: listCheckoutSessionsQuery,
  dashboard: dashboardQuery(listCheckoutSessionsQuery),
} as const;
const retrieveSessionQuery = { api: expandOnlyQuery, dashboard: dashboardQuery(expandOnlyQuery) };
const lineItemsQuery = {
  api: listCheckoutSessionLineItemsQuery,
  dashboard: dashboardQuery(listCheckoutSessionLineItemsQuery),
} as const;

function idParam(req: Request, res: Response): string | null {
  const { id } = req.params;
  if (!id) {
    sendError(res, 400, 'invalid_request_error', 'id is required');
    return null;
  }
  return id;
}

async function answerSession(
  res: Response,
  merchant: MerchantRow,
  row: CheckoutSessionRow,
  expand: readonly string[] | undefined,
  status = 200,
): Promise<void> {
  const tree = parseExpand(res, 'checkout_session', expand, { list: false });
  if (!tree) return;
  const dto = toCheckoutSessionDTO(row);
  await expandObjects([dto], 'checkout_session', tree, merchant.id);
  res.status(status).json(dto);
}

async function sessionOr404(
  id: string,
  merchant: MerchantRow,
  scope: AppScope = null,
): Promise<CheckoutSessionRow> {
  const db = getDb();
  const row = await findSessionForMerchant(db, id, merchant.id);
  // An app scope sees a session only when every line is one of its products
  // (ADR 0027 D2, `checkoutSessionsInScope`); any other is an unknown id.
  const predicate = checkoutSessionsInScope(scope);
  if (!row || !(await rowInScope(db, checkoutSessions, checkoutSessions.id, row.id, predicate))) {
    throw new CheckoutError(404, 'resource_missing', 'checkout session not found');
  }
  return row;
}

/** What a create carries, as the contract parsed it. */
type CreateCheckoutSessionBody = z.output<typeof createCheckoutSessionParams>;

/**
 * A first-party app checks out only its own catalog (ADR 0027 D2): every line
 * a price of one of its products, or `price_data` naming one; nothing the
 * scope does not see — an inline `product_data`, a coupon. A line outside the
 * scope answers what an unknown price or product answers.
 *
 * The one seller it may name is its OWN: a connected account named under its
 * prefix (`accountRefPrefix`), paid in FairCoin only, straight to the seller's
 * own wallet — the session's whole order is on behalf of that seller, with no
 * fee, so nothing passes through the merchant. Another scope's seller answers
 * what an unknown account answers.
 * Returns whether it answered.
 */
async function refusedOutsideScope(
  res: Response,
  merchant: MerchantRow,
  body: CreateCheckoutSessionBody,
  scope: AppScope,
): Promise<boolean> {
  if (scope === null) return false;
  const outside = (param: string) => {
    sendAppScopeForbidden(
      res,
      "a first-party app's checkout sells only its own products, with no coupons and no seller but its own, paid in FairCoin",
      param,
    );
    return true;
  };
  if (body.connected_account !== undefined) {
    const seller = await findAccountByPublicId(getDb(), merchant.id, body.connected_account);
    if (!seller || !accountInScope(seller.externalRef, scope)) {
      throw new CheckoutError(
        400,
        'resource_missing',
        `no such connected account: '${body.connected_account}'`,
        'connected_account',
      );
    }
    const methods = body.payment_method_types;
    if (methods === undefined || methods.length !== 1 || methods[0] !== 'faircoin') {
      return outside('payment_method_types');
    }
  }
  if (body.discounts !== undefined) return outside('discounts');
  const lines = body.line_items ?? [];
  if (lines.length === 0) return outside('line_items');
  const db = getDb();
  for (const [index, line] of lines.entries()) {
    const param = `line_items[${index}]`;
    if (line.connected_account !== undefined) return outside(`${param}[connected_account]`);
    if (line.price !== undefined) {
      const price = await findPriceForMerchant(db, line.price, merchant.id);
      if (!price || !(await rowInScope(db, prices, prices.id, price.id, pricesInScope(scope)))) {
        throw new CheckoutError(
          400,
          'resource_missing',
          `no such price: '${line.price}'`,
          `${param}[price]`,
        );
      }
      continue;
    }
    const product = line.price_data?.product;
    if (product === undefined) return outside(`${param}[price_data][product_data]`);
    const found = await findProductForMerchant(db, product, merchant.id);
    if (!found || !inScope(found.app, scope)) {
      throw new CheckoutError(
        400,
        'resource_missing',
        `no such product: '${product}'`,
        `${param}[price_data][product]`,
      );
    }
  }
  return false;
}

/** The merchant's session routes, as data — mounted on the API and on Orbit's dashboard. */
export function checkoutSessionRoutes(deps: CheckoutDeps): CatalogRoute[] {
  return [
    {
      method: 'post',
      path: '/checkout_sessions',
      appScope: 'confined',
      core: async (req, res, merchant, _surface, _actor, scope) => {
        const parsed = createCheckoutSessionParams.safeParse(req.body ?? {});
        if (!parsed.success) {
          sendValidationError(res, parsed.error);
          return;
        }
        if (await refusedOutsideScope(res, merchant, parsed.data, scope)) return;
        if (!refuseUnknownTaxCodes(res, parsed.data)) return;
        if (!parseExpand(res, 'checkout_session', parsed.data.expand, { list: false })) return;
        const row = await createCheckoutSession(merchant, parsed.data, deps);
        await answerSession(res, merchant, row, parsed.data.expand, 201);
      },
    },
    {
      method: 'get',
      path: '/checkout_sessions',
      core: async (req, res, merchant, surface) => {
        const query = parseQuery(req, res, listSessionsQuery[surface]);
        if (!query) return;
        const db = getDb();
        const intent = await resolveListReference(
          res,
          'payment_intent',
          query.payment_intent,
          async (id) => (await findIntentForMerchant(db, id, merchant.id))?.id ?? null,
        );
        if (!intent.ok) return;
        const link = await resolveListReference(
          res,
          'payment_link',
          query.payment_link,
          async (id) => (await findLinkForMerchant(db, id, merchant.id))?.id ?? null,
        );
        if (!link.ok) return;
        const customer = await resolveListReference(
          res,
          'customer',
          query.customer,
          async (id) => (await findLiveCustomerForMerchant(db, id, merchant.id))?.id ?? null,
        );
        if (!customer.ok) return;
        await answerList(req, res, {
          query,
          type: 'checkout_session',
          merchantId: merchant.id,
          cursor: async (publicId) =>
            (await findSessionForMerchant(db, publicId, merchant.id))?.id ?? null,
          fetch: (page) =>
            listSessionsForMerchant(db, {
              merchantId: merchant.id,
              paymentIntentId: intent.id,
              paymentLinkId: link.id,
              customerId: customer.id,
              status: query.status,
              page,
            }),
          serialize: toCheckoutSessionDTO,
        });
      },
    },
    {
      method: 'get',
      path: '/checkout_sessions/:id',
      appScope: 'confined',
      core: async (req, res, merchant, surface, _actor, scope) => {
        const id = idParam(req, res);
        if (!id) return;
        const query = parseQuery(req, res, retrieveSessionQuery[surface]);
        if (!query) return;
        if (!parseExpand(res, 'checkout_session', query.expand, { list: false })) return;
        await answerSession(res, merchant, await sessionOr404(id, merchant, scope), query.expand);
      },
    },
    {
      method: 'post',
      path: '/checkout_sessions/:id',
      core: async (req, res, merchant) => {
        const id = idParam(req, res);
        if (!id) return;
        const parsed = updateCheckoutSessionParams.safeParse(req.body ?? {});
        if (!parsed.success) {
          sendValidationError(res, parsed.error);
          return;
        }
        if (!parseExpand(res, 'checkout_session', parsed.data.expand, { list: false })) return;
        const db = getDb();
        const row =
          parsed.data.metadata === undefined
            ? ((await findSessionForMerchant(db, id, merchant.id)) ?? 'missing')
            : await updateSessionMetadata(db, id, merchant.id, parsed.data.metadata);
        if (row === 'missing')
          throw new CheckoutError(404, 'resource_missing', 'checkout session not found');
        if (row === 'limit_exceeded') {
          throw new CheckoutError(400, 'parameter_invalid', METADATA_LIMIT_MESSAGE, 'metadata');
        }
        await answerSession(res, merchant, row, parsed.data.expand);
      },
    },
    {
      method: 'post',
      path: '/checkout_sessions/:id/expire',
      appScope: 'confined',
      core: async (req, res, merchant, _surface, _actor, scope) => {
        const id = idParam(req, res);
        if (!id) return;
        const parsed = expireCheckoutSessionParams.safeParse(req.body ?? {});
        if (!parsed.success) {
          sendValidationError(res, parsed.error);
          return;
        }
        const row = await expireSessionForMerchant(await sessionOr404(id, merchant, scope));
        await answerSession(res, merchant, row, parsed.data.expand);
      },
    },
    {
      // The EU right of withdrawal from a one-time purchase (ADR 0027 D9); an
      // app withdraws its own orders (ADR 0027 D2, coordinator 2026-12-19).
      method: 'post',
      path: '/checkout_sessions/:id/withdraw',
      appScope: 'confined',
      core: async (req, res, merchant, _surface, _actor, scope) => {
        const id = idParam(req, res);
        if (!id) return;
        const parsed = withdrawParams.safeParse(req.body ?? {});
        if (!parsed.success) {
          sendValidationError(res, parsed.error);
          return;
        }
        await sessionOr404(id, merchant, scope);
        res.status(200).json(toWithdrawalDTO(await withdrawCheckoutSession(merchant, id)));
      },
    },
    {
      method: 'get',
      path: '/checkout_sessions/:id/line_items',
      core: async (req, res, merchant, surface) => {
        const id = idParam(req, res);
        if (!id) return;
        const query = parseQuery(req, res, lineItemsQuery[surface]);
        if (!query) return;
        const session = await sessionOr404(id, merchant);
        const db = getDb();
        // A session has at most twenty lines; the list contract pages over
        // them in their order, the cursor being a line's own `li_…`.
        const lines = await listLineItems(db, session.id);
        await answerList(req, res, {
          query: { ...query, created: undefined },
          type: 'item',
          merchantId: merchant.id,
          cursor: async (publicId) =>
            (await findLineItemInSession(db, session.id, publicId))?.id ?? null,
          fetch: async (page) => {
            const index = (lineId: string | undefined) =>
              lineId === undefined ? -1 : lines.findIndex((line) => line.id === lineId);
            let window = lines;
            if (page.after !== undefined) window = lines.slice(index(page.after) + 1);
            else if (page.before !== undefined) {
              const end = index(page.before);
              window = lines.slice(Math.max(0, end - page.limit), end);
              return { data: window, hasMore: end - page.limit > 0 };
            }
            return { data: window.slice(0, page.limit), hasMore: window.length > page.limit };
          },
          serialize: toCheckoutLineItemDTO,
        });
      },
    },
  ];
}

// ---- Payer routes ---------------------------------------------------------------------

function clientSecretOf(req: Request): string | undefined {
  return req.header('X-Peable-Client-Secret') ?? undefined;
}

/**
 * The session a payer may act on, or the answer already sent. Unknown session
 * and wrong secret answer differently (404 / 403), as the payment intent's
 * payer read does: the id is not a secret, the client secret is.
 */
async function payerSession(
  req: Request,
  res: Response,
): Promise<{ session: CheckoutSessionRow; merchant: MerchantRow } | null> {
  const id = idParam(req, res);
  if (!id) return null;
  const secret = clientSecretOf(req);
  if (!secret) {
    sendError(res, 401, 'authentication_error', 'missing client_secret');
    return null;
  }
  const db = getDb();
  const session = await findSessionByPublicId(db, id);
  if (!session) {
    sendError(res, 404, 'invalid_request_error', 'checkout session not found');
    return null;
  }
  if (session.clientSecret === null || !verifySecret(secret, session.clientSecret)) {
    sendError(res, 403, 'permission_error', 'invalid client_secret');
    return null;
  }
  const merchant = await findMerchantById(db, session.merchantId);
  if (!merchant) {
    sendError(res, 404, 'invalid_request_error', 'checkout session not found');
    return null;
  }
  // Every payer route — read, edit, confirm — sees the session only after a
  // FairCoin payment under a replaced recipient key is retired (ADR 0002).
  return { session: await sessionForPayer(session), merchant };
}

/** The discount as the payer sees it: the code they typed, or the coupon's name, and its terms. */
async function discountView(
  session: CheckoutSessionRow,
): Promise<CheckoutSessionPublic['discount']> {
  if (session.couponId === null) return null;
  const db = getDb();
  const [coupon, code] = await Promise.all([
    findCouponById(db, session.couponId),
    session.promotionCodeId ? findPromotionCodeById(db, session.promotionCodeId) : null,
  ]);
  if (!coupon) return null;
  return {
    promotion_code: code?.code ?? null,
    coupon_name: coupon.name,
    amount_off: coupon.amountOff,
    percent_off: coupon.percentOffBps === null ? null : coupon.percentOffBps / 100,
  };
}

/** The whole payer view of a session. */
export async function publicSessionDTO(
  session: CheckoutSessionRow,
  merchant: MerchantRow,
): Promise<CheckoutSessionPublic> {
  const db = getDb();
  const [lines, display, brandingRow, intent, setup, discount, faircoin] = await Promise.all([
    listLineItems(db, session.id),
    resolveMerchantDisplay(merchant),
    findBranding(db, merchant.id),
    session.paymentIntentId ? findIntentById(db, session.paymentIntentId) : null,
    setupClientSecretOf(session),
    discountView(session),
    faircoinAvailabilityOf(session, merchant),
  ]);
  return toCheckoutSessionPublicDTO({
    session,
    lines,
    merchant: display,
    branding: toCheckoutBranding(merchant, brandingRow),
    paymentIntent: intent ? toPayerPaymentIntentDTO(intent) : null,
    setupIntent: setup,
    discount,
    termsOfServiceUrl: brandingRow.termsOfServiceUrl,
    publishableKey: publishableKeyFor(session),
    providerAccount: await providerAccountForCheckout(session, merchant, lines, intent),
    faircoin,
  });
}

function answerPayer(res: Response, body: CheckoutSessionPublic): void {
  // A payer's view carries a client secret: never cached by anything in front.
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(body);
}

/** Build the checkout-session router: merchant API + payer routes. */
export function createCheckoutSessionsRouter(deps: {
  requireMerchant: RequestHandler;
  /** The bound on the anonymous payer routes of one session (`lib/checkoutSessionPayerLimit.ts`); one per router by default. */
  sessionPayerLimit?: RequestHandler;
  /** The per-payer bound on FairCoin confirms (`lib/faircoinPayerLimit.ts`); one per router by default. */
  faircoinPayerLimit?: RequestHandler;
  checkout?: CheckoutDeps;
}): Router {
  const checkoutDeps = deps.checkout ?? {};
  /** The checkout's dependencies for this payer's request: where their connection is. */
  const payerDeps = (req: Request): CheckoutDeps => ({
    ...checkoutDeps,
    payer: payerSignalsOf(req),
  });
  const faircoinPayerLimit = deps.faircoinPayerLimit ?? createFaircoinPayerLimit();
  const sessionPayerLimit = deps.sessionPayerLimit ?? createCheckoutSessionPayerLimit();
  const router = Router();
  router.use(
    createCatalogApiRouter(checkoutSessionRoutes(checkoutDeps), {
      requireMerchant: deps.requireMerchant,
    }),
  );

  router.get(
    '/v1/checkout_sessions/:id/public',
    sessionPayerLimit,
    wrap(async (req, res) => {
      const found = await payerSession(req, res);
      if (!found) return;
      // Tax is priced before the payer is shown a price and a button.
      const primed = await primeSessionTax(found.session, found.merchant, payerDeps(req));
      answerPayer(res, await publicSessionDTO(primed, found.merchant));
    }),
  );

  router.post(
    '/v1/checkout_sessions/:id/public',
    sessionPayerLimit,
    wrap(async (req, res) => {
      const found = await payerSession(req, res);
      if (!found) return;
      const parsed = updateCheckoutSessionPublicParams.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      try {
        const row = await updateSessionAsPayer(
          found.session,
          found.merchant,
          parsed.data,
          payerDeps(req),
        );
        answerPayer(res, await publicSessionDTO(row, found.merchant));
      } catch (error) {
        sendCheckoutError(res, error);
      }
    }),
  );

  router.post(
    '/v1/checkout_sessions/:id/public/confirm',
    sessionPayerLimit,
    wrap(async (req, res) => {
      const found = await payerSession(req, res);
      if (!found) return;
      const parsed = confirmCheckoutSessionPublicParams.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      // A FairCoin confirm may hand out a fresh address in the recipient's
      // wallet: one payer's share of that is bounded (ADR 0021 D9).
      if (
        payerMethodOf(found.session, parsed.data.payment_method_type) === 'faircoin' &&
        !(await passesLimit(faircoinPayerLimit, req, res))
      ) {
        return;
      }
      try {
        const row = await confirmSessionAsPayer(found.session, found.merchant, payerDeps(req), {
          paymentMethodType: parsed.data.payment_method_type,
          locale: parsed.data.locale,
        });
        answerPayer(res, await publicSessionDTO(row, found.merchant));
      } catch (error) {
        sendCheckoutError(res, error);
      }
    }),
  );

  return router;
}
