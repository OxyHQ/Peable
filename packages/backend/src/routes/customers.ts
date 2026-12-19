/**
 * Customers (`cus_…`, ADR 0016) — Stripe's surface: create, retrieve, update,
 * delete, list (`email=` exact). A deleted customer is a tombstone that still
 * retrieves, as `{id, object: 'customer', deleted: true}`.
 *
 * Every request schema is the contract's (`@peable.to/contracts`
 * `customerRoutes`): this file validates with those objects and decides
 * nothing about the wire's shape.
 */
import { findLiveTestClockForMerchant } from '../db/billingEngine/testClockRepository';
import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import type { MerchantRow } from '../db/merchants/merchantRepository';
import {
  METADATA_LIMIT_MESSAGE,
  createCustomerParams,
  expandOnlyQuery,
  listCustomersQuery,
  toAddress,
  toShipping,
  updateCustomerParams,
} from '@peable.to/contracts';
import { getDb } from '../db/postgres';
import {
  OxyAccountTakenError,
  findCustomerForMerchant,
  listCustomersForMerchant,
  type CustomerFields,
} from '../db/customers/customerRepository';
import {
  CustomerParameterError,
  createCustomer,
  deleteCustomer,
  updateCustomerFields,
} from '../services/customers/customerService';
import { toCustomerDTO, toDeletedCustomerDTO } from '../lib/serialize';
import {
  requireAuthenticated,
  requireAuthenticatedInAppScope,
  sendError,
  sendValidationError,
  wrap,
  requireScope,
} from '../lib/http';
import { idempotent } from '../lib/idempotency';
import { expandObjects, parseExpand } from '../lib/expand';
import { answerList, parseQuery } from '../lib/list';
import { resolveMerchant, resolveScopedMerchant } from './paymentIntents';

function clear<T>(value: T | '' | undefined): T | null | undefined {
  if (value === undefined) return undefined;
  return value === '' ? null : value;
}

/**
 * `POST /v1/customers/:id` — and the dashboard's `POST /customers/:id`
 * (`routes/billingEngine/dashboardCustomers.ts`), so the two surfaces validate,
 * write and answer the same way.
 */
export async function updateCustomerCore(
  req: Request,
  res: Response,
  merchant: MerchantRow,
): Promise<void> {
  const { id } = req.params;
  if (!id) {
    sendError(res, 400, 'invalid_request_error', 'id is required');
    return;
  }
  const parsed = updateCustomerParams.safeParse(req.body ?? {});
  if (!parsed.success) {
    sendValidationError(res, parsed.error);
    return;
  }
  const body = parsed.data;
  const expand = parseExpand(res, 'customer', body.expand, { list: false });
  if (!expand) return;
  const customer = await findCustomerForMerchant(getDb(), id, merchant.id);
  if (!customer || customer.deletedAt !== null) {
    sendError(res, 404, 'invalid_request_error', 'customer not found');
    return;
  }
  const address = clear(body.address);
  const shipping = clear(body.shipping);
  try {
    const result = await updateCustomerFields(merchant, customer, {
      email: clear(body.email),
      name: clear(body.name),
      phone: clear(body.phone),
      description: clear(body.description),
      address: address === undefined || address === null ? address : toAddress(address),
      shipping: shipping === undefined || shipping === null ? shipping : toShipping(shipping),
      ...(body.preferred_locales !== undefined
        ? { preferredLocales: body.preferred_locales === '' ? [] : body.preferred_locales }
        : {}),
      metadata: body.metadata,
      defaultPaymentMethod: clear(body.invoice_settings?.default_payment_method),
    });
    if (result === 'missing') {
      sendError(res, 404, 'invalid_request_error', 'customer not found');
      return;
    }
    if (result === 'limit_exceeded') {
      sendError(
        res,
        400,
        'invalid_request_error',
        METADATA_LIMIT_MESSAGE,
        'parameter_invalid',
        'metadata',
      );
      return;
    }
    const dto = toCustomerDTO(result);
    await expandObjects([dto], 'customer', expand, merchant.id);
    res.status(200).json(dto);
  } catch (error) {
    if (error instanceof CustomerParameterError) {
      sendError(res, 400, 'invalid_request_error', error.message, error.code, error.param);
      return;
    }
    throw error;
  }
}

export function createCustomersRouter(deps: { requireMerchant: RequestHandler }): Router {
  const router = Router();
  const { requireMerchant } = deps;

  router.post(
    '/v1/customers',
    requireMerchant,
    requireAuthenticated,
    requireScope('payments:write'),
    idempotent,
    wrap(async (req, res) => {
      const merchant = await resolveMerchant(req, res);
      if (!merchant) return;
      const parsed = createCustomerParams.safeParse(req.body ?? {});
      if (!parsed.success) {
        sendValidationError(res, parsed.error);
        return;
      }
      const body = parsed.data;
      const expand = parseExpand(res, 'customer', body.expand, { list: false });
      if (!expand) return;
      // A new customer has no payment methods, so none can be its default:
      // a `pm_…` is born attached by a SetupIntent on an EXISTING customer.
      if (body.invoice_settings?.default_payment_method !== undefined) {
        sendError(
          res,
          400,
          'invalid_request_error',
          'a new customer has no attached payment method to make its default',
          'parameter_invalid',
          'invoice_settings[default_payment_method]',
        );
        return;
      }
      const fields: CustomerFields = {
        ...(body.email !== undefined ? { email: body.email } : {}),
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.address !== undefined ? { address: toAddress(body.address) } : {}),
        ...(body.shipping !== undefined ? { shipping: toShipping(body.shipping) } : {}),
        ...(body.preferred_locales !== undefined
          ? { preferredLocales: body.preferred_locales }
          : {}),
      };
      let testClockId: string | null = null;
      if (body.test_clock !== undefined) {
        // Test mode only (ADR 0018 §3): a live customer lives on the wall clock.
        const clock = merchant.livemode
          ? null
          : await findLiveTestClockForMerchant(getDb(), body.test_clock, merchant.id);
        if (!clock) {
          sendError(
            res,
            400,
            'invalid_request_error',
            merchant.livemode
              ? 'test clocks exist in test mode only'
              : `no such test clock: '${body.test_clock}'`,
            merchant.livemode ? 'parameter_invalid' : 'resource_missing',
            'test_clock',
          );
          return;
        }
        testClockId = clock.id;
      }
      // ADR 0027 D4: a customer IS an Oxy account only when Oxy says so. The
      // service middleware verified `X-Oxy-User-Id` live with Oxy (oxy ADR
      // 0066) and set `serviceActingAs`; a body naming any other account — or
      // naming one with no verified acting-for — is refused, never trusted.
      if (body.oxy_account !== undefined) {
        const actingFor = (req as OxyAuthRequest).serviceActingAs?.userId;
        if (actingFor !== body.oxy_account) {
          sendError(
            res,
            403,
            'permission_error',
            actingFor === undefined
              ? 'oxy_account needs the request to act for that Oxy account (X-Oxy-User-Id, verified by Oxy)'
              : 'oxy_account must be the Oxy account this request acts for',
            'parameter_invalid',
            'oxy_account',
          );
          return;
        }
      }
      let customer: Awaited<ReturnType<typeof createCustomer>>;
      try {
        customer = await createCustomer(merchant, {
          ...fields,
          metadata: body.metadata ?? {},
          testClockId,
          oxyAccountId: body.oxy_account ?? null,
        });
      } catch (error) {
        if (error instanceof OxyAccountTakenError) {
          sendError(
            res,
            400,
            'invalid_request_error',
            'a live customer for this Oxy account already exists; find it with GET /v1/customers?oxy_account=',
            'resource_already_exists',
            'oxy_account',
          );
          return;
        }
        throw error;
      }
      const dto = toCustomerDTO(customer);
      await expandObjects([dto], 'customer', expand, merchant.id);
      res.status(201).json(dto);
    }),
  );

  router.get(
    '/v1/customers',
    requireMerchant,
    // Customers are shared on the merchant (one per Oxy account, ADR 0027
    // D4): an app scope reads them, and writes none (D2).
    requireAuthenticatedInAppScope,
    requireScope('payments:read'),
    wrap(async (req, res) => {
      const resolved = await resolveScopedMerchant(req, res);
      if (!resolved) return;
      const { merchant } = resolved;
      const query = parseQuery(req, res, listCustomersQuery);
      if (!query) return;
      const db = getDb();
      await answerList(req, res, {
        query,
        type: 'customer',
        merchantId: merchant.id,
        cursor: async (publicId) => {
          const row = await findCustomerForMerchant(db, publicId, merchant.id);
          return row && row.deletedAt === null ? row.id : null;
        },
        fetch: (page) =>
          listCustomersForMerchant(db, {
            merchantId: merchant.id,
            email: query.email,
            oxyAccountId: query.oxy_account,
            page,
          }),
        serialize: toCustomerDTO,
      });
    }),
  );

  router.get(
    '/v1/customers/:id',
    requireMerchant,
    // Customers are shared on the merchant (one per Oxy account, ADR 0027
    // D4): an app scope reads them, and writes none (D2).
    requireAuthenticatedInAppScope,
    requireScope('payments:read'),
    wrap(async (req, res) => {
      const resolved = await resolveScopedMerchant(req, res);
      if (!resolved) return;
      const { merchant } = resolved;
      const { id } = req.params;
      if (!id) {
        sendError(res, 400, 'invalid_request_error', 'id is required');
        return;
      }
      const query = parseQuery(req, res, expandOnlyQuery);
      if (!query) return;
      const expand = parseExpand(res, 'customer', query.expand, { list: false });
      if (!expand) return;
      const customer = await findCustomerForMerchant(getDb(), id, merchant.id);
      if (!customer) {
        sendError(res, 404, 'invalid_request_error', 'customer not found');
        return;
      }
      if (customer.deletedAt !== null) {
        res.status(200).json(toDeletedCustomerDTO(customer));
        return;
      }
      const dto = toCustomerDTO(customer);
      await expandObjects([dto], 'customer', expand, merchant.id);
      res.status(200).json(dto);
    }),
  );

  router.post(
    '/v1/customers/:id',
    requireMerchant,
    requireAuthenticated,
    requireScope('payments:write'),
    idempotent,
    wrap(async (req, res) => {
      const merchant = await resolveMerchant(req, res);
      if (!merchant) return;
      await updateCustomerCore(req, res, merchant);
    }),
  );

  /**
   * Delete — a tombstone, its payment methods detached. Idempotent by nature:
   * deleting a deleted customer answers the tombstone again.
   */
  router.delete(
    '/v1/customers/:id',
    requireMerchant,
    requireAuthenticated,
    requireScope('payments:write'),
    wrap(async (req, res) => {
      const merchant = await resolveMerchant(req, res);
      if (!merchant) return;
      const { id } = req.params;
      if (!id) {
        sendError(res, 400, 'invalid_request_error', 'id is required');
        return;
      }
      const deleted = await deleteCustomer(merchant, id);
      if (deleted) {
        res.status(200).json(toDeletedCustomerDTO(deleted));
        return;
      }
      const existing = await findCustomerForMerchant(getDb(), id, merchant.id);
      if (existing && existing.deletedAt !== null) {
        res.status(200).json(toDeletedCustomerDTO(existing));
        return;
      }
      sendError(res, 404, 'invalid_request_error', 'customer not found');
    }),
  );

  return router;
}
