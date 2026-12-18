/**
 * Billing credits — ADR 0027 D6: credit types, credit grants and the balance
 * summary. Validated with the contract's schemas (`@peable.to/contracts`); the
 * dashboard surface adds its `environment` toggle to the same schema.
 */
import {
  createCreditGrantParams,
  createCreditTypeParams,
  creditBalanceSummaryQuery,
  creditGrantActionParams,
  expandOnlyQuery,
  listCreditGrantsQuery,
  listCreditTypesQuery,
  updateCreditGrantParams,
  updateCreditTypeParams,
} from '@peable.to/contracts';
import {
  findCreditGrantForMerchant,
  findCreditTypeForMerchant,
  listCreditGrants,
  listCreditTypes,
} from '../../db/billingEngine/creditRepository';
import { findCustomerForMerchant } from '../../db/customers/customerRepository';
import { getDb } from '../../db/postgres';
import { answerList, parseQuery, resolveListReference, surfaceQuery } from '../../lib/list';
import {
  changeCreditGrant,
  changeCreditType,
  createCreditGrant,
  createCreditType,
  creditBalanceSummary,
  expireCreditGrant,
  retrieveCreditGrant,
  retrieveCreditType,
  toCreditGrantDTO,
  toCreditTypeDTO,
  voidCreditGrant,
} from '../../services/billingEngine/credits';
import type { CatalogRoute } from '../catalogRoutes';
import { answerObject, cleared, idParam, parseBody } from './helpers';

const retrieveExpandQuery = surfaceQuery(expandOnlyQuery);
const typesQuery = surfaceQuery(listCreditTypesQuery);
const grantsQuery = surfaceQuery(listCreditGrantsQuery);
const balanceQuery = surfaceQuery(creditBalanceSummaryQuery);

const creditTypeRoutes: CatalogRoute[] = [
  {
    method: 'post',
    path: '/billing/credit_types',
    core: async (req, res, merchant) => {
      const body = parseBody(req, res, createCreditTypeParams);
      if (!body) return;
      const row = await createCreditType(merchant, {
        lookupKey: body.lookup_key,
        name: body.name,
        metadata: body.metadata ?? {},
      });
      res.status(200).json(toCreditTypeDTO(row));
    },
  },
  {
    method: 'get',
    path: '/billing/credit_types',
    core: async (req, res, merchant, surface) => {
      const query = parseQuery(req, res, typesQuery[surface]);
      if (!query) return;
      const db = getDb();
      await answerList(req, res, {
        query,
        type: 'billing.credit_type',
        merchantId: merchant.id,
        cursor: async (publicId) =>
          (await findCreditTypeForMerchant(db, publicId, merchant.id))?.id ?? null,
        fetch: (page) =>
          listCreditTypes(db, { merchantId: merchant.id, page, lookupKey: query.lookup_key }),
        serialize: toCreditTypeDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_types/:id',
    core: async (req, res, merchant, surface) => {
      const id = idParam(req, res);
      if (!id || !parseQuery(req, res, retrieveExpandQuery[surface])) return;
      res.status(200).json(toCreditTypeDTO(await retrieveCreditType(merchant, id)));
    },
  },
  {
    method: 'post',
    path: '/billing/credit_types/:id',
    core: async (req, res, merchant) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, updateCreditTypeParams) : null;
      if (!id || !body) return;
      const row = await changeCreditType(merchant, id, {
        ...(body.name ? { name: body.name } : {}),
        ...(body.metadata ? { metadata: body.metadata } : {}),
      });
      res.status(200).json(toCreditTypeDTO(row));
    },
  },
];

const creditGrantRoutes: CatalogRoute[] = [
  {
    method: 'post',
    path: '/billing/credit_grants',
    core: async (req, res, merchant) => {
      const body = parseBody(req, res, createCreditGrantParams);
      if (!body) return;
      const row = await createCreditGrant(merchant, {
        customer: body.customer,
        creditType: body.credit_type,
        amount: body.amount,
        category: body.category,
        effectiveAt: body.effective_at,
        expiresAt: body.expires_at,
        priority: body.priority,
        name: body.name,
        metadata: body.metadata ?? {},
      });
      await answerObject(res, merchant, 'billing.credit_grant', toCreditGrantDTO(row), body.expand);
    },
  },
  {
    method: 'get',
    path: '/billing/credit_grants',
    core: async (req, res, merchant, surface) => {
      const query = parseQuery(req, res, grantsQuery[surface]);
      if (!query) return;
      const db = getDb();
      const customer = await resolveListReference(
        res,
        'customer',
        query.customer,
        async (id) => (await findCustomerForMerchant(db, id, merchant.id))?.id ?? null,
      );
      if (!customer.ok) return;
      const creditType = await resolveListReference(
        res,
        'credit_type',
        query.credit_type,
        async (id) => (await findCreditTypeForMerchant(db, id, merchant.id))?.id ?? null,
      );
      if (!creditType.ok) return;
      await answerList(req, res, {
        query,
        type: 'billing.credit_grant',
        merchantId: merchant.id,
        cursor: async (publicId) =>
          (await findCreditGrantForMerchant(db, publicId, merchant.id))?.id ?? null,
        fetch: (page) =>
          listCreditGrants(db, {
            merchantId: merchant.id,
            page,
            customerId: customer.id,
            creditTypeId: creditType.id,
          }),
        serialize: toCreditGrantDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_grants/:id',
    core: async (req, res, merchant, surface) => {
      const id = idParam(req, res);
      const query = id ? parseQuery(req, res, retrieveExpandQuery[surface]) : null;
      if (!id || !query) return;
      const row = await retrieveCreditGrant(merchant, id);
      await answerObject(
        res,
        merchant,
        'billing.credit_grant',
        toCreditGrantDTO(row),
        query.expand,
      );
    },
  },
  {
    method: 'post',
    path: '/billing/credit_grants/:id',
    core: async (req, res, merchant) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, updateCreditGrantParams) : null;
      if (!id || !body) return;
      const row = await changeCreditGrant(merchant, id, {
        expiresAt: cleared(body.expires_at),
        metadata: body.metadata,
      });
      await answerObject(res, merchant, 'billing.credit_grant', toCreditGrantDTO(row), body.expand);
    },
  },
  {
    method: 'post',
    path: '/billing/credit_grants/:id/expire',
    core: async (req, res, merchant) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, creditGrantActionParams) : null;
      if (!id || !body) return;
      const row = await expireCreditGrant(merchant, id);
      await answerObject(res, merchant, 'billing.credit_grant', toCreditGrantDTO(row), body.expand);
    },
  },
  {
    method: 'post',
    path: '/billing/credit_grants/:id/void',
    core: async (req, res, merchant) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, creditGrantActionParams) : null;
      if (!id || !body) return;
      const row = await voidCreditGrant(merchant, id);
      await answerObject(res, merchant, 'billing.credit_grant', toCreditGrantDTO(row), body.expand);
    },
  },
  {
    method: 'get',
    path: '/billing/credit_balance_summary',
    core: async (req, res, merchant, surface) => {
      const query = parseQuery(req, res, balanceQuery[surface]);
      if (!query) return;
      res.status(200).json(
        await creditBalanceSummary(merchant, {
          customer: query.customer,
          creditType: query.credit_type,
        }),
      );
    },
  },
];

export const CREDIT_ROUTES: readonly CatalogRoute[] = [...creditTypeRoutes, ...creditGrantRoutes];
