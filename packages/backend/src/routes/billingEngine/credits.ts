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
import { z } from 'zod';
import { APP_SCOPE_PATTERN, OXY_MERCHANT_APPLICATION_ID } from '@peable.to/contracts/vocabulary';
import {
  creditBalanceTransactionsInScope,
  creditGrantsInScope,
  creditReservationsInScope,
  rowInScope,
} from '../../db/appScope';
import { creditBalanceTransactions, creditGrants, creditReservations } from '../../db/schema';
import type { MerchantRow } from '../../db/merchants/merchantRepository';
import { type AppScope, inScope } from '../../lib/appScope';
import {
  findCreditGrantForMerchant,
  findCreditTypeByRefForMerchant,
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
import { invalid, missing } from '../../services/billingEngine/errors';
import type { CatalogRoute } from '../catalogRoutes';
import { answerObject, cleared, idParam, parseBody } from './helpers';

const retrieveExpandQuery = surfaceQuery(expandOnlyQuery);
const typesQuery = surfaceQuery(listCreditTypesQuery);
const grantsQuery = surfaceQuery(listCreditGrantsQuery);
const balanceQuery = surfaceQuery(creditBalanceSummaryQuery);
const reservationsQuery = surfaceQuery(listCreditReservationsQuery);
const ledgerQuery = surfaceQuery(listCreditBalanceTransactionsQuery);

/**
 * A first-party app spends only its own credit types (ADR 0027 D2): each
 * guard answers what an unknown id answers when the object is outside the
 * request's app scope, and does nothing for a caller with none.
 */
async function creditTypeInScopeOr404(merchant: MerchantRow, publicId: string, scope: AppScope) {
  if (scope === null) return;
  const row = await findCreditTypeForMerchant(getDb(), publicId, merchant.id);
  if (!row || !inScope(row.app, scope)) throw missing('credit type');
}

/** The credit type a create names (`crtyp_…` or its `lookup_key`), in the scope. */
async function namedCreditTypeInScope(merchant: MerchantRow, ref: string, scope: AppScope) {
  if (scope === null) return;
  const row = await findCreditTypeByRefForMerchant(getDb(), ref, merchant.id);
  if (!row || !inScope(row.app, scope)) throw missing('credit type', 'credit_type');
}

async function creditGrantInScopeOr404(merchant: MerchantRow, publicId: string, scope: AppScope) {
  if (scope === null) return;
  const db = getDb();
  const row = await findCreditGrantForMerchant(db, publicId, merchant.id);
  if (
    !row ||
    !(await rowInScope(db, creditGrants, creditGrants.id, row.id, creditGrantsInScope(scope)))
  ) {
    throw missing('credit grant');
  }
}

async function creditReservationInScopeOr404(
  merchant: MerchantRow,
  publicId: string,
  scope: AppScope,
) {
  if (scope === null) return;
  const db = getDb();
  const row = await findCreditReservationForMerchant(db, publicId, merchant.id);
  const predicate = creditReservationsInScope(scope);
  if (
    !row ||
    !(await rowInScope(db, creditReservations, creditReservations.id, row.id, predicate))
  ) {
    throw missing('credit reservation');
  }
}

/** Orbit names the app scope a credit type belongs to on the Oxy merchant; the API never does. */
const dashboardCreateCreditTypeParams = createCreditTypeParams.extend({
  app: z.string().regex(APP_SCOPE_PATTERN).optional(),
});

const creditTypeRoutes: CatalogRoute[] = [
  {
    method: 'post',
    path: '/billing/credit_types',
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
      // The API's body is the dashboard's without `app`.
      const body: z.output<typeof dashboardCreateCreditTypeParams> | null =
        surface === 'dashboard'
          ? parseBody(req, res, dashboardCreateCreditTypeParams)
          : parseBody(req, res, createCreditTypeParams);
      if (!body) return;
      const named = body.app;
      if (named !== undefined && merchant.oxyAppId !== OXY_MERCHANT_APPLICATION_ID) {
        throw invalid('app scopes exist only on the Oxy merchant', 'app');
      }
      const row = await createCreditType(merchant, {
        lookupKey: body.lookup_key,
        name: body.name,
        metadata: body.metadata ?? {},
        app: scope ?? named ?? null,
      });
      res.status(200).json(toCreditTypeDTO(row));
    },
  },
  {
    method: 'get',
    path: '/billing/credit_types',
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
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
          listCreditTypes(db, {
            merchantId: merchant.id,
            page,
            lookupKey: query.lookup_key,
            appScope: scope,
          }),
        serialize: toCreditTypeDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_types/:id',
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
      const id = idParam(req, res);
      if (!id || !parseQuery(req, res, retrieveExpandQuery[surface])) return;
      await creditTypeInScopeOr404(merchant, id, scope);
      res.status(200).json(toCreditTypeDTO(await retrieveCreditType(merchant, id)));
    },
  },
  {
    method: 'post',
    path: '/billing/credit_types/:id',
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, updateCreditTypeParams) : null;
      if (!id || !body) return;
      await creditTypeInScopeOr404(merchant, id, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const body = parseBody(req, res, createCreditGrantParams);
      if (!body) return;
      await namedCreditTypeInScope(merchant, body.credit_type, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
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
            appScope: scope,
          }),
        serialize: toCreditGrantDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_grants/:id',
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
      const id = idParam(req, res);
      const query = id ? parseQuery(req, res, retrieveExpandQuery[surface]) : null;
      if (!id || !query) return;
      await creditGrantInScopeOr404(merchant, id, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, updateCreditGrantParams) : null;
      if (!id || !body) return;
      await creditGrantInScopeOr404(merchant, id, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, creditGrantActionParams) : null;
      if (!id || !body) return;
      await creditGrantInScopeOr404(merchant, id, scope);
      const row = await expireCreditGrant(merchant, id);
      await answerObject(res, merchant, 'billing.credit_grant', toCreditGrantDTO(row), body.expand);
    },
  },
  {
    method: 'post',
    path: '/billing/credit_grants/:id/void',
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, creditGrantActionParams) : null;
      if (!id || !body) return;
      await creditGrantInScopeOr404(merchant, id, scope);
      const row = await voidCreditGrant(merchant, id);
      await answerObject(res, merchant, 'billing.credit_grant', toCreditGrantDTO(row), body.expand);
    },
  },
  {
    method: 'get',
    path: '/billing/credit_balance_summary',
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
      const query = parseQuery(req, res, balanceQuery[surface]);
      if (!query) return;
      res.status(200).json(
        await creditBalanceSummary(merchant, {
          customer: query.customer,
          oxyAccount: query.oxy_account,
          creditType: query.credit_type,
          appScope: scope,
        }),
      );
    },
  },
];

const creditReservationRoutes: CatalogRoute[] = [
  {
    method: 'post',
    path: '/billing/credit_reservations',
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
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
      await namedCreditTypeInScope(merchant, body.credit_type, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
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
            appScope: scope,
          }),
        serialize: toCreditReservationDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_reservations/:id',
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
      const id = idParam(req, res);
      const query = id ? parseQuery(req, res, retrieveExpandQuery[surface]) : null;
      if (!id || !query) return;
      await creditReservationInScopeOr404(merchant, id, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, settleCreditReservationParams) : null;
      if (!id || !body) return;
      await creditReservationInScopeOr404(merchant, id, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, extendCreditReservationParams) : null;
      if (!id || !body) return;
      await creditReservationInScopeOr404(merchant, id, scope);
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
    appScope: 'confined',
    core: async (req, res, merchant, _surface, _actor, scope) => {
      const id = idParam(req, res);
      const body = id ? parseBody(req, res, releaseCreditReservationParams) : null;
      if (!id || !body) return;
      await creditReservationInScopeOr404(merchant, id, scope);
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
    // An app reads its own part of the ledger: its credit types' (ADR 0027 D2).
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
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
            scope: creditBalanceTransactionsInScope(scope),
          }),
        serialize: toCreditBalanceTransactionDTO,
      });
    },
  },
  {
    method: 'get',
    path: '/billing/credit_balance_transactions/:id',
    appScope: 'confined',
    core: async (req, res, merchant, surface, _actor, scope) => {
      const id = idParam(req, res);
      const query = id ? parseQuery(req, res, retrieveExpandQuery[surface]) : null;
      if (!id || !query) return;
      const db = getDb();
      const row = await findCreditBalanceTransactionForMerchant(db, id, merchant.id);
      if (
        !row ||
        !(await rowInScope(
          db,
          creditBalanceTransactions,
          creditBalanceTransactions.id,
          row.id,
          creditBalanceTransactionsInScope(scope),
        ))
      ) {
        throw missing('credit balance transaction');
      }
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
