/**
 * Billing credits — ADR 0027 D6: credit types, credit grants, the balance
 * summary, reservations and the credit ledger. Validated with the contract's schemas (`@peable.to/contracts`); the
 * dashboard surface adds its `environment` toggle to the same schema.
 */
import {
  createCreditGrantParams,
  createCreditReservationParams,
  createCreditTypeParams,
  creditBalanceSummaryQuery,
  creditGrantActionParams,
  expandOnlyQuery,
  extendCreditReservationParams,
  listCreditBalanceTransactionsQuery,
  listCreditGrantsQuery,
  listCreditReservationsQuery,
  listCreditTypesQuery,
  releaseCreditReservationParams,
  settleCreditReservationParams,
  updateCreditGrantParams,
  updateCreditTypeParams,
} from '@peable.to/contracts';
import type { OxyAuthRequest } from '@oxy.so/core/server';
import {
  findCreditGrantForMerchant,
  findCreditTypeForMerchant,
  listCreditGrants,
  listCreditTypes,
} from '../../db/billingEngine/creditRepository';
import {
  findCreditBalanceTransactionForMerchant,
  findCreditReservationForMerchant,
  listCreditBalanceTransactions,
  listCreditReservations,
} from '../../db/billingEngine/creditReservationRepository';
import { findCustomerForMerchant } from '../../db/customers/customerRepository';
import { getDb } from '../../db/postgres';
import { sendError } from '../../lib/http';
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
import {
  createCreditReservation,
  extendCreditReservation,
  releaseCreditReservation,
  retrieveCreditReservation,
  settleCreditReservation,
  toCreditBalanceTransactionDTO,
  toCreditReservationDTO,
} from '../../services/billingEngine/creditReservations';
import { missing } from '../../services/billingEngine/errors';
import type { CatalogRoute } from '../catalogRoutes';
import { answerObject, cleared, idParam, parseBody } from './helpers';

const retrieveExpandQuery = surfaceQuery(expandOnlyQuery);
const typesQuery = surfaceQuery(listCreditTypesQuery);
const grantsQuery = surfaceQuery(listCreditGrantsQuery);
const balanceQuery = surfaceQuery(creditBalanceSummaryQuery);
const reservationsQuery = surfaceQuery(listCreditReservationsQuery);
const ledgerQuery = surfaceQuery(listCreditBalanceTransactionsQuery);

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
          oxyAccount: query.oxy_account,
          creditType: query.credit_type,
        }),
      );
    },
  },
];

const creditReservationRoutes: CatalogRoute[] = [
  {
    method: 'post',
    path: '/billing/credit_reservations',
    core: async (req, res, merchant) => {
      const body = parseBody(req, res, createCreditReservationParams);
      if (!body) return;
      // Spending a person's credits by their Oxy account needs the request to
      // act for that person: the rule and the 403 of `POST /v1/customers` with
      // `oxy_account` (ADR 0027 D4). `customer` stays the merchant's own key.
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
      const row = await createCreditReservation(merchant, {
        customer: body.customer,
        oxyAccount: body.oxy_account,
        creditType: body.credit_type,
        amount: body.amount,
        idempotencyKey: body.idempotency_key,
        expiresAt: body.expires_at,
        metadata: body.metadata ?? {},
      });
      await answerObject(
        res,
        merchant,
        'billing.credit_reservation',
        toCreditReservationDTO(row),
        body.expand,
      );
    },
  },
  {
    method: 'get',
    path: '/billing/credit_reservations',
    core: async (req, res, merchant, surface) => {
      const query = parseQuery(req, res, reservationsQuery[surface]);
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
        type: 'billing.credit_reservation',
        merchantId: merchant.id,
        cursor: async (publicId) =>
          (await findCreditReservationForMerchant(db, publicId, merchant.id))?.id ?? null,
        fetch: (page) =>
          listCreditReservations(db, {
            merchantId: merchant.id,
            page,
            customerId: customer.id,
            creditTypeId: creditType.id,
            status: query.status,
          }),
        serialize: toCreditReservationDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_reservations/:id',
    core: async (req, res, merchant, surface) => {
      const id = idParam(req, res);
      const query = id ? parseQuery(req, res, retrieveExpandQuery[surface]) : null;
      if (!id || !query) return;
      const row = await retrieveCreditReservation(merchant, id);
      await answerObject(
        res,
        merchant,
        'billing.credit_reservation',
        toCreditReservationDTO(row),
        query.expand,
      );
    },
  },
  {
    method: 'post',
    path: '/billing/credit_reservations/:id/settle',
    core: async (req, res, merchant) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, settleCreditReservationParams) : null;
      if (!id || !body) return;
      const row = await settleCreditReservation(merchant, id, { amount: body.amount });
      await answerObject(
        res,
        merchant,
        'billing.credit_reservation',
        toCreditReservationDTO(row),
        body.expand,
      );
    },
  },
  {
    method: 'post',
    path: '/billing/credit_reservations/:id/extend',
    core: async (req, res, merchant) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, extendCreditReservationParams) : null;
      if (!id || !body) return;
      const row = await extendCreditReservation(merchant, id, { expiresAt: body.expires_at });
      await answerObject(
        res,
        merchant,
        'billing.credit_reservation',
        toCreditReservationDTO(row),
        body.expand,
      );
    },
  },
  {
    method: 'post',
    path: '/billing/credit_reservations/:id/release',
    core: async (req, res, merchant) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, releaseCreditReservationParams) : null;
      if (!id || !body) return;
      const row = await releaseCreditReservation(merchant, id);
      await answerObject(
        res,
        merchant,
        'billing.credit_reservation',
        toCreditReservationDTO(row),
        body.expand,
      );
    },
  },
];

const creditLedgerRoutes: CatalogRoute[] = [
  {
    method: 'get',
    path: '/billing/credit_balance_transactions',
    core: async (req, res, merchant, surface) => {
      const query = parseQuery(req, res, ledgerQuery[surface]);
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
      const creditGrant = await resolveListReference(
        res,
        'credit_grant',
        query.credit_grant,
        async (id) => (await findCreditGrantForMerchant(db, id, merchant.id))?.id ?? null,
      );
      if (!creditGrant.ok) return;
      const creditReservation = await resolveListReference(
        res,
        'credit_reservation',
        query.credit_reservation,
        async (id) => (await findCreditReservationForMerchant(db, id, merchant.id))?.id ?? null,
      );
      if (!creditReservation.ok) return;
      await answerList(req, res, {
        query,
        type: 'billing.credit_balance_transaction',
        merchantId: merchant.id,
        cursor: async (publicId) =>
          (await findCreditBalanceTransactionForMerchant(db, publicId, merchant.id))?.id ?? null,
        fetch: (page) =>
          listCreditBalanceTransactions(db, {
            merchantId: merchant.id,
            page,
            customerId: customer.id,
            creditTypeId: creditType.id,
            creditGrantId: creditGrant.id,
            creditReservationId: creditReservation.id,
          }),
        serialize: toCreditBalanceTransactionDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_balance_transactions/:id',
    core: async (req, res, merchant, surface) => {
      const id = idParam(req, res);
      const query = id ? parseQuery(req, res, retrieveExpandQuery[surface]) : null;
      if (!id || !query) return;
      const row = await findCreditBalanceTransactionForMerchant(getDb(), id, merchant.id);
      if (!row) throw missing('credit balance transaction');
      await answerObject(
        res,
        merchant,
        'billing.credit_balance_transaction',
        toCreditBalanceTransactionDTO(row),
        query.expand,
      );
    },
  },
];

export const CREDIT_ROUTES: readonly CatalogRoute[] = [
  ...creditTypeRoutes,
  ...creditGrantRoutes,
  ...creditReservationRoutes,
  ...creditLedgerRoutes,
];
