import { z } from 'zod';
import { listOf } from '../../common/envelopes';
import { defineObject, type Expand, expandable } from '../../common/objects';
import {
  clearable,
  expandOnlyQuery,
  expandParam,
  idParam,
  listQuery,
  metadataCreateParam,
  metadataUpdateParam,
  unixSecondsParam,
} from '../../common/params';
import { livemode, metadata, unixSeconds } from '../../common/primitives';
import { defineRoute } from '../../route';
import {
  CREDIT_GRANT_CATEGORIES,
  CREDIT_GRANT_PRIORITY,
  CREDIT_GRANT_SOURCE_TYPES,
} from '../../vocabulary/catalog';
import {
  creditAmount,
  creditAmountParam,
  creditTypeLookupKey,
  creditTypeRefParam,
  oxyAccountParam,
  shortText,
} from './params';

/**
 * Billing credits (ADR 0027 D6), Stripe's Billing Credits with the unit made
 * the merchant's own: a credit type (`crtyp_…`) is an app unit such as
 * `gemies_credit`, and a credit grant (`credgr_…`) gives a customer an amount
 * of one. Credits are never money: they cannot be redeemed, refunded as cash or
 * used outside the merchant's apps, so nothing here moves funds.
 *
 * An amount of credits is a base-unit string of its credit type: a whole
 * number of units, never a float.
 */

/** A credit type (`crtyp_…`): the unit an app's credits are counted in. */
export const creditTypeSchema = defineObject(
  'billing.credit_type',
  'CreditType',
  z
    .object({
      id: z.string(),
      object: z.literal('billing.credit_type'),
      livemode,
      lookup_key: z
        .string()
        .describe('What an app names its credits by; unique per merchant, never reused.'),
      name: z.string(),
      metadata,
      app: z
        .string()
        .nullable()
        .describe(
          "The app scope that owns it on the Oxy merchant (ADR 0027 D2): set from the creating first-party app's verified registry declaration, or by Orbit; never from a request body, and it never changes. `null` for every other merchant's and the Oxy merchant's own.",
        ),
      created: unixSeconds,
    })
    .strict(),
  {
    examples: [
      {
        id: 'crtyp_0193b8f2c1a87d3e9f51',
        object: 'billing.credit_type',
        livemode: false,
        lookup_key: 'gemies_credit',
        name: 'Gemies credits',
        metadata: {},
        app: 'gemies',
        created: 1793750400,
      },
    ],
  },
);
export type CreditType = Expand<z.output<typeof creditTypeSchema>>;

/**
 * What created a grant: `api`, a request; `invoice_line_item`, a paid invoice's
 * line whose price carries a `credit_grant`; `checkout_session_line_item`, a
 * paid payment-mode Checkout Session's line whose price carries one. The
 * references name the line and its invoice or session (`null` when another
 * type).
 */
export const creditGrantSourceSchema = z
  .object({
    type: z.enum(CREDIT_GRANT_SOURCE_TYPES),
    invoice: z.string().nullable().describe('The paid invoice (`in_…`) that granted it.'),
    invoice_line_item: z
      .string()
      .nullable()
      .describe('Its line (`il_…`) whose price carries the `credit_grant`.'),
    checkout_session: z
      .string()
      .nullable()
      .describe('The paid payment-mode Checkout Session (`cs_…`) that granted it.'),
    checkout_session_line_item: z
      .string()
      .nullable()
      .describe('Its line (`li_…`) whose price carries the `credit_grant`.'),
  })
  .strict()
  .describe(
    'What created the grant: `api`, a request to this API, or a paid line whose price grants credits (Peable extension: the references).',
  );

/**
 * A credit grant (`credgr_…`): an amount of one credit type given to a
 * customer, usable from `effective_at` until `expires_at` unless voided.
 */
export const creditGrantSchema = defineObject(
  'billing.credit_grant',
  'CreditGrant',
  z
    .object({
      id: z.string(),
      object: z.literal('billing.credit_grant'),
      livemode,
      customer: expandable('customer', '`cus_…`, or the Customer with `expand[]=customer`.'),
      credit_type: z.string().describe('The credit type (`crtyp_…`) the amount is counted in.'),
      amount: creditAmount.describe('How many units of `credit_type` it grants.'),
      category: z
        .enum(CREDIT_GRANT_CATEGORIES)
        .describe('`paid`: bought. `promotional`: given. Neither is redeemable for money.'),
      effective_at: unixSeconds.describe('From when the credits count toward the balance.'),
      expires_at: unixSeconds.nullable().describe('When the unspent credits lapse; `null` never.'),
      priority: z
        .number()
        .int()
        .min(CREDIT_GRANT_PRIORITY.min)
        .max(CREDIT_GRANT_PRIORITY.max)
        .describe('Spending order, Stripe’s: the lower is spent first.'),
      name: z.string().nullable(),
      source: creditGrantSourceSchema,
      metadata,
      voided_at: unixSeconds
        .nullable()
        .describe('When it was voided: a voided grant no longer counts, ever.'),
      amount_voided: creditAmount.describe(
        "Peable extension: the part of `amount` a refund or credit note of what paid for it took back (unconsumed credits only); `'0'` when none. It no longer counts toward the balance. A full refund also sets `voided_at`.",
      ),
      created: unixSeconds,
      updated: unixSeconds,
    })
    .strict(),
  {
    examples: [
      {
        id: 'credgr_0193b8f2c1a87d3e9f52',
        object: 'billing.credit_grant',
        livemode: false,
        customer: 'cus_0193b8f2c1a87d3e9f4a',
        credit_type: 'crtyp_0193b8f2c1a87d3e9f51',
        amount: '1000',
        category: 'promotional',
        effective_at: 1793750400,
        expires_at: 1793836800,
        priority: 50,
        name: 'Daily free credits',
        source: {
          type: 'api',
          invoice: null,
          invoice_line_item: null,
          checkout_session: null,
          checkout_session_line_item: null,
        },
        metadata: {},
        voided_at: null,
        amount_voided: '0',
        created: 1793750400,
        updated: 1793750400,
      },
    ],
  },
);
export type CreditGrant = Expand<z.output<typeof creditGrantSchema>>;

/** One credit type's balance in a {@link creditBalanceSummarySchema}. */
export const creditBalanceSchema = z
  .object({
    credit_type: z.string().describe('The credit type (`crtyp_…`).'),
    available_balance: creditAmount.describe(
      'What can be reserved now: the live grants (effective, not expired, not voided) less what was settled from them and what is held on them.',
    ),
    ledger_balance: creditAmount.describe(
      'The live grants less what was settled from them, not counting holds (Stripe’s meaning): `available_balance` plus what is held.',
    ),
  })
  .strict();

/** `GET /v1/billing/credit_balance_summary`: a customer's balance, per credit type. */
export const creditBalanceSummarySchema = defineObject(
  'billing.credit_balance_summary',
  'CreditBalanceSummary',
  z
    .object({
      object: z.literal('billing.credit_balance_summary'),
      livemode,
      customer: z
        .string()
        .nullable()
        .describe(
          'The customer (`cus_…`); `null` when asked by `oxy_account` and that account has no live customer of this merchant (its balances are zero).',
        ),
      balances: z
        .array(creditBalanceSchema)
        .describe(
          'One entry per credit type: the one asked for, or every type the customer was ever granted, by `lookup_key`.',
        ),
    })
    .strict(),
  {
    examples: [
      {
        object: 'billing.credit_balance_summary',
        livemode: false,
        customer: 'cus_0193b8f2c1a87d3e9f4a',
        balances: [
          {
            credit_type: 'crtyp_0193b8f2c1a87d3e9f51',
            available_balance: '1000',
            ledger_balance: '1000',
          },
        ],
      },
    ],
  },
);
export type CreditBalanceSummary = Expand<z.output<typeof creditBalanceSummarySchema>>;

declare module '../../common/objects' {
  interface ObjectMap {
    'billing.credit_type': CreditType;
    'billing.credit_grant': CreditGrant;
    'billing.credit_balance_summary': CreditBalanceSummary;
  }
}

// ---- Requests --------------------------------------------------------------------------

export const createCreditTypeParams = z
  .object({
    lookup_key: creditTypeLookupKey.describe('Unique per merchant, for ever: `gemies_credit`.'),
    name: shortText(80),
    metadata: metadataCreateParam.optional(),
  })
  .strict();
export type CreateCreditTypeParams = z.input<typeof createCreditTypeParams>;

export const updateCreditTypeParams = z
  .object({
    name: shortText(80).optional(),
    metadata: metadataUpdateParam.optional(),
  })
  .strict();
export type UpdateCreditTypeParams = z.input<typeof updateCreditTypeParams>;

export const listCreditTypesQuery = listQuery({
  lookup_key: creditTypeLookupKey.optional(),
});
export type CreditTypeListParams = z.input<typeof listCreditTypesQuery>;

export const createCreditGrantParams = z
  .object({
    customer: idParam.describe('The customer (`cus_…`) the credits are for.'),
    credit_type: idParam.describe('The credit type (`crtyp_…`) they are counted in.'),
    amount: creditAmountParam.describe(
      'How many units of `credit_type`: a positive integer string.',
    ),
    category: z.enum(CREDIT_GRANT_CATEGORIES),
    effective_at: unixSecondsParam.optional().describe("Default now (the customer's clock)."),
    expires_at: unixSecondsParam
      .optional()
      .describe('After `effective_at` and in the future. Absent: the credits never lapse.'),
    priority: z
      .number()
      .int()
      .min(CREDIT_GRANT_PRIORITY.min)
      .max(CREDIT_GRANT_PRIORITY.max)
      .optional()
      .describe(`Default ${CREDIT_GRANT_PRIORITY.default}. The lower is spent first.`),
    name: shortText(100).optional(),
    metadata: metadataCreateParam.optional(),
    expand: expandParam.optional(),
  })
  .strict();
export type CreateCreditGrantParams = z.input<typeof createCreditGrantParams>;

export const updateCreditGrantParams = z
  .object({
    expires_at: clearable(unixSecondsParam)
      .optional()
      .describe("In the future; `''` removes the expiry. Not on a voided or lapsed grant."),
    metadata: metadataUpdateParam.optional(),
    expand: expandParam.optional(),
  })
  .strict();
export type UpdateCreditGrantParams = z.input<typeof updateCreditGrantParams>;

/** `expire` and `void` take nothing but `expand[]`. */
export const creditGrantActionParams = z.object({ expand: expandParam.optional() }).strict();
export type CreditGrantActionParams = z.input<typeof creditGrantActionParams>;

export const listCreditGrantsQuery = listQuery({
  customer: idParam.optional().describe('Only this customer’s grants (`cus_…`).'),
  credit_type: idParam.optional().describe('Only grants of this credit type (`crtyp_…`).'),
});
export type CreditGrantListParams = z.input<typeof listCreditGrantsQuery>;

export const creditBalanceSummaryQuery = z
  .object({
    customer: idParam
      .optional()
      .describe('The customer (`cus_…`). Exactly one of `customer` and `oxy_account`.'),
    oxy_account: oxyAccountParam.optional(),
    credit_type: creditTypeRefParam
      .optional()
      .describe(
        'Only this credit type: its id (`crtyp_…`) or `lookup_key`; absent, every type the customer was granted.',
      ),
  })
  .strict();
export type CreditBalanceSummaryParams = z.input<typeof creditBalanceSummaryQuery>;

const creditTypeId = { id: 'The credit type (`crtyp_…`).' };
const creditGrantId = { id: 'The credit grant (`credgr_…`).' };

export const creditRoutes = [
  defineRoute({
    operationId: 'createCreditType',
    method: 'post',
    path: '/v1/billing/credit_types',
    tag: 'Billing credits',
    summary: 'Create a credit type',
    description: 'The unit an app counts its credits in. Its `lookup_key` is never reused.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    body: createCreditTypeParams,
    response: creditTypeSchema,
    sdk: 'billing.creditTypes.create',
  }),
  defineRoute({
    operationId: 'listCreditTypes',
    method: 'get',
    path: '/v1/billing/credit_types',
    tag: 'Billing credits',
    summary: 'List credit types',
    auth: 'service',
    scope: 'payments:read',
    query: listCreditTypesQuery,
    response: listOf(creditTypeSchema),
    sdk: 'billing.creditTypes.list',
    expandable: 'billing.credit_type',
  }),
  defineRoute({
    operationId: 'retrieveCreditType',
    method: 'get',
    path: '/v1/billing/credit_types/{id}',
    tag: 'Billing credits',
    summary: 'Retrieve a credit type',
    auth: 'service',
    scope: 'payments:read',
    params: creditTypeId,
    query: expandOnlyQuery,
    response: creditTypeSchema,
    sdk: 'billing.creditTypes.retrieve',
  }),
  defineRoute({
    operationId: 'updateCreditType',
    method: 'post',
    path: '/v1/billing/credit_types/{id}',
    tag: 'Billing credits',
    summary: 'Update a credit type',
    description: 'Only `name` and `metadata` change.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: creditTypeId,
    body: updateCreditTypeParams,
    response: creditTypeSchema,
    sdk: 'billing.creditTypes.update',
  }),
  defineRoute({
    operationId: 'createCreditGrant',
    method: 'post',
    path: '/v1/billing/credit_grants',
    tag: 'Billing credits',
    summary: 'Create a credit grant',
    description:
      'Gives the customer `amount` units of `credit_type`. Records `billing.credit_grant.created`.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    body: createCreditGrantParams,
    response: creditGrantSchema,
    sdk: 'billing.creditGrants.create',
    expandable: 'billing.credit_grant',
  }),
  defineRoute({
    operationId: 'listCreditGrants',
    method: 'get',
    path: '/v1/billing/credit_grants',
    tag: 'Billing credits',
    summary: 'List credit grants',
    auth: 'service',
    scope: 'payments:read',
    query: listCreditGrantsQuery,
    response: listOf(creditGrantSchema),
    sdk: 'billing.creditGrants.list',
    expandable: 'billing.credit_grant',
  }),
  defineRoute({
    operationId: 'retrieveCreditGrant',
    method: 'get',
    path: '/v1/billing/credit_grants/{id}',
    tag: 'Billing credits',
    summary: 'Retrieve a credit grant',
    auth: 'service',
    scope: 'payments:read',
    params: creditGrantId,
    query: expandOnlyQuery,
    response: creditGrantSchema,
    sdk: 'billing.creditGrants.retrieve',
    expandable: 'billing.credit_grant',
  }),
  defineRoute({
    operationId: 'updateCreditGrant',
    method: 'post',
    path: '/v1/billing/credit_grants/{id}',
    tag: 'Billing credits',
    summary: 'Update a credit grant',
    description: 'Only `expires_at` and `metadata` change. Records `billing.credit_grant.updated`.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: creditGrantId,
    body: updateCreditGrantParams,
    response: creditGrantSchema,
    sdk: 'billing.creditGrants.update',
    expandable: 'billing.credit_grant',
  }),
  defineRoute({
    operationId: 'expireCreditGrant',
    method: 'post',
    path: '/v1/billing/credit_grants/{id}/expire',
    tag: 'Billing credits',
    summary: 'Expire a credit grant',
    description:
      "Sets `expires_at` to now (the customer's clock): its unspent credits lapse. Records `billing.credit_grant.updated`.",
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: creditGrantId,
    body: creditGrantActionParams,
    response: creditGrantSchema,
    sdk: 'billing.creditGrants.expire',
    expandable: 'billing.credit_grant',
  }),
  defineRoute({
    operationId: 'voidCreditGrant',
    method: 'post',
    path: '/v1/billing/credit_grants/{id}/void',
    tag: 'Billing credits',
    summary: 'Void a credit grant',
    description: 'The grant no longer counts, ever. Records `billing.credit_grant.updated`.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: creditGrantId,
    body: creditGrantActionParams,
    response: creditGrantSchema,
    sdk: 'billing.creditGrants.voidGrant',
    expandable: 'billing.credit_grant',
  }),
  defineRoute({
    operationId: 'retrieveCreditBalanceSummary',
    method: 'get',
    path: '/v1/billing/credit_balance_summary',
    tag: 'Billing credits',
    summary: "A customer's credit balance",
    description:
      "Per credit type: the live grants (effective, not expired, not voided, on the customer's clock) less what was settled from them (`ledger_balance`) and, for `available_balance`, less what is held. By `customer` or `oxy_account`; an account with no customer has zero balances.",
    auth: 'service',
    scope: 'payments:read',
    query: creditBalanceSummaryQuery,
    response: creditBalanceSummarySchema,
    sdk: 'billing.creditBalanceSummary.retrieve',
  }),
] as const;
