import { z } from 'zod';
import { listOf } from '../../common/envelopes';
import { defineObject, type Expand, expandable } from '../../common/objects';
import {
  expandOnlyQuery,
  expandParam,
  idParam,
  listQuery,
  metadataCreateParam,
  unixSecondsParam,
} from '../../common/params';
import { livemode, metadata, unixSeconds } from '../../common/primitives';
import { defineRoute } from '../../route';
import {
  CREDIT_BALANCE_TRANSACTION_TYPES,
  CREDIT_RESERVATION_EXPIRY,
  CREDIT_RESERVATION_STATUSES,
} from '../../vocabulary/catalog';
import {
  creditAmount,
  creditAmountOrZeroParam,
  creditAmountParam,
  creditTypeRefParam,
  oxyAccountParam,
} from './params';

/**
 * Credit reservations and the credit ledger (ADR 0027 D6). Stripe has no
 * reservations; inference needs them: an app holds credits before a unit of
 * work (a model turn) and then settles exactly what it consumed, the rest
 * returning to the balance (oxy ADR 0009's reserve → settle | release).
 *
 * Every movement is a credit balance transaction (`crbt_…`) against ONE grant,
 * so a grant that lapses takes only its unspent remainder with it. Credits are
 * never money: nothing here moves funds.
 */

/** A credit reservation (`crres_…`): credits held for a customer until settled, released or lapsed. */
export const creditReservationSchema = defineObject(
  'billing.credit_reservation',
  'CreditReservation',
  z
    .object({
      id: z.string(),
      object: z.literal('billing.credit_reservation'),
      livemode,
      customer: expandable('customer', '`cus_…`, or the Customer with `expand[]=customer`.'),
      credit_type: z.string().describe('The credit type (`crtyp_…`) the amount is counted in.'),
      amount: creditAmount.describe('How many units are held.'),
      amount_settled: creditAmount
        .nullable()
        .describe(
          'What the settle spent (≤ `amount`; the rest was returned, or, if the hold had lapsed, it was debited straight from the balance). `null` unless settled.',
        ),
      status: z
        .enum(CREDIT_RESERVATION_STATUSES)
        .describe(
          '`held` until settled, released or expired. A hold past `expires_at` reads `expired` even before the sweep records it. An expired reservation can still be settled (a direct debit), and then reads `settled`.',
        ),
      idempotency_key: z
        .string()
        .describe(
          "The app's key for the unit of work, unique per merchant for ever: a reserve retried with it returns this reservation instead of holding twice.",
        ),
      expires_at: unixSeconds.describe(
        "When an unsettled hold lapses back to the balance (the customer's clock); `extend` moves it later.",
      ),
      closed_at: unixSeconds
        .nullable()
        .describe(
          'When it stopped being held: settled, released, or `expires_at` for an expired one.',
        ),
      metadata,
      created: unixSeconds,
      updated: unixSeconds,
    })
    .strict(),
  {
    examples: [
      {
        id: 'crres_0193b8f2c1a87d3e9f53',
        object: 'billing.credit_reservation',
        livemode: false,
        customer: 'cus_0193b8f2c1a87d3e9f4a',
        credit_type: 'crtyp_0193b8f2c1a87d3e9f51',
        amount: '120',
        amount_settled: '87',
        status: 'settled',
        idempotency_key: 'turn_8f2c1a87',
        expires_at: 1793751300,
        closed_at: 1793750412,
        metadata: {},
        created: 1793750400,
        updated: 1793750412,
      },
    ],
  },
);
export type CreditReservation = Expand<z.output<typeof creditReservationSchema>>;

/**
 * A credit balance transaction (`crbt_…`): one movement of a reservation
 * against one grant. A grant's unspent remainder is its `amount` less its
 * settlements and less what its held reservations hold.
 */
export const creditBalanceTransactionSchema = defineObject(
  'billing.credit_balance_transaction',
  'CreditBalanceTransaction',
  z
    .object({
      id: z.string(),
      object: z.literal('billing.credit_balance_transaction'),
      livemode,
      customer: expandable('customer', '`cus_…`, or the Customer with `expand[]=customer`.'),
      credit_type: z.string().describe('The credit type (`crtyp_…`).'),
      credit_grant: z.string().describe('The grant (`credgr_…`) this movement is against.'),
      credit_reservation: z.string().describe('The reservation (`crres_…`) that moved it.'),
      type: z
        .enum(CREDIT_BALANCE_TRANSACTION_TYPES)
        .describe(
          '`reservation`: held from the grant. `settlement`: the held part spent. `release`: the held part returned (a release, a settle’s remainder or an expiry). `debit`: spent straight from the grant, settling a reservation whose hold had lapsed.',
        ),
      amount: creditAmount.describe('Units moved; positive, its direction is `type`.'),
      created: unixSeconds,
    })
    .strict(),
  {
    examples: [
      {
        id: 'crbt_0193b8f2c1a87d3e9f54',
        object: 'billing.credit_balance_transaction',
        livemode: false,
        customer: 'cus_0193b8f2c1a87d3e9f4a',
        credit_type: 'crtyp_0193b8f2c1a87d3e9f51',
        credit_grant: 'credgr_0193b8f2c1a87d3e9f52',
        credit_reservation: 'crres_0193b8f2c1a87d3e9f53',
        type: 'settlement',
        amount: '87',
        created: 1793750412,
      },
    ],
  },
);
export type CreditBalanceTransaction = Expand<z.output<typeof creditBalanceTransactionSchema>>;

declare module '../../common/objects' {
  interface ObjectMap {
    'billing.credit_reservation': CreditReservation;
    'billing.credit_balance_transaction': CreditBalanceTransaction;
  }
}

// ---- Requests --------------------------------------------------------------------------

const { defaultSeconds, maxSeconds } = CREDIT_RESERVATION_EXPIRY;

export const createCreditReservationParams = z
  .object({
    customer: idParam
      .optional()
      .describe('The customer (`cus_…`). Exactly one of `customer` and `oxy_account`.'),
    oxy_account: oxyAccountParam.optional(),
    credit_type: creditTypeRefParam,
    amount: creditAmountParam.describe('How many units to hold: a positive integer string.'),
    idempotency_key: z
      .string()
      .min(1)
      .max(255)
      .describe(
        "The app's key for this unit of work (its turn or operation id), unique per merchant for ever. A reserve with a key already used returns that reservation, whatever its status, if it names the same customer, credit type and amount, and is refused otherwise.",
      ),
    expires_at: unixSecondsParam
      .optional()
      .describe(
        `When an unsettled hold lapses back, on the customer's clock: in the future and at most ${maxSeconds / 3600} hours ahead. Default ${defaultSeconds / 60} minutes from now.`,
      ),
    metadata: metadataCreateParam.optional(),
    expand: expandParam.optional(),
  })
  .strict();
export type CreateCreditReservationParams = z.input<typeof createCreditReservationParams>;

export const settleCreditReservationParams = z
  .object({
    amount: creditAmountOrZeroParam.describe(
      'What the work consumed: at most the reserved `amount`. The rest is returned to the balance.',
    ),
    expand: expandParam.optional(),
  })
  .strict();
export type SettleCreditReservationParams = z.input<typeof settleCreditReservationParams>;

export const extendCreditReservationParams = z
  .object({
    expires_at: unixSecondsParam.describe(
      `The hold's new end, on the customer's clock: no earlier than the current \`expires_at\` and at most ${maxSeconds / 3600} hours from now. The same \`expires_at\` again changes nothing.`,
    ),
    expand: expandParam.optional(),
  })
  .strict();
export type ExtendCreditReservationParams = z.input<typeof extendCreditReservationParams>;

/** `release` takes nothing but `expand[]`. */
export const releaseCreditReservationParams = z.object({ expand: expandParam.optional() }).strict();
export type ReleaseCreditReservationParams = z.input<typeof releaseCreditReservationParams>;

export const listCreditReservationsQuery = listQuery({
  customer: idParam.optional().describe('Only this customer’s reservations (`cus_…`).'),
  credit_type: idParam.optional().describe('Only reservations of this credit type (`crtyp_…`).'),
  status: z
    .enum(CREDIT_RESERVATION_STATUSES)
    .optional()
    .describe('Only reservations recorded with this status.'),
});
export type CreditReservationListParams = z.input<typeof listCreditReservationsQuery>;

export const listCreditBalanceTransactionsQuery = listQuery({
  customer: idParam.optional().describe('Only this customer’s movements (`cus_…`).'),
  credit_type: idParam.optional().describe('Only movements of this credit type (`crtyp_…`).'),
  credit_grant: idParam.optional().describe('Only movements against this grant (`credgr_…`).'),
  credit_reservation: idParam
    .optional()
    .describe('Only movements of this reservation (`crres_…`).'),
});
export type CreditBalanceTransactionListParams = z.input<typeof listCreditBalanceTransactionsQuery>;

const creditReservationId = { id: 'The credit reservation (`crres_…`).' };
const creditBalanceTransactionId = { id: 'The credit balance transaction (`crbt_…`).' };

export const creditReservationRoutes = [
  defineRoute({
    operationId: 'createCreditReservation',
    method: 'post',
    path: '/v1/billing/credit_reservations',
    tag: 'Billing credits',
    summary: 'Reserve credits',
    description:
      "Holds `amount` units of the customer's available credits, taken from the live grants by `priority` (lower first), then earliest `expires_at` (none last), then oldest; a hold may span several grants. Fewer available than asked is `insufficient_credits` and holds nothing. By `oxy_account`, the request must act for that account (`X-Oxy-User-Id`, verified by Oxy), as `POST /v1/customers` requires; otherwise 403. Records `billing.credit_reservation.created`.",
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    body: createCreditReservationParams,
    response: creditReservationSchema,
    sdk: 'billing.creditReservations.create',
    expandable: 'billing.credit_reservation',
  }),
  defineRoute({
    operationId: 'listCreditReservations',
    method: 'get',
    path: '/v1/billing/credit_reservations',
    tag: 'Billing credits',
    summary: 'List credit reservations',
    auth: 'service',
    scope: 'payments:read',
    query: listCreditReservationsQuery,
    response: listOf(creditReservationSchema),
    sdk: 'billing.creditReservations.list',
    expandable: 'billing.credit_reservation',
  }),
  defineRoute({
    operationId: 'retrieveCreditReservation',
    method: 'get',
    path: '/v1/billing/credit_reservations/{id}',
    tag: 'Billing credits',
    summary: 'Retrieve a credit reservation',
    auth: 'service',
    scope: 'payments:read',
    params: creditReservationId,
    query: expandOnlyQuery,
    response: creditReservationSchema,
    sdk: 'billing.creditReservations.retrieve',
    expandable: 'billing.credit_reservation',
  }),
  defineRoute({
    operationId: 'settleCreditReservation',
    method: 'post',
    path: '/v1/billing/credit_reservations/{id}/settle',
    tag: 'Billing credits',
    summary: 'Settle a credit reservation',
    description:
      "Spends `amount` (at most the reserved `amount`) from the hold and returns the rest. If the hold has lapsed (`expired`, swept or not), the credits went back, so `amount` is DEBITED from the customer's available balance now instead, by the same spending order (`debit` ledger rows); if the balance does not cover it, `insufficient_credits` and nothing is debited. Settling a settled reservation with the same `amount` returns it unchanged; a released one is `credit_reservation_unexpected_state`. Records `billing.credit_reservation.settled` (after `…expired` for a hold that lapsed unrecorded).",
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: creditReservationId,
    body: settleCreditReservationParams,
    response: creditReservationSchema,
    sdk: 'billing.creditReservations.settle',
    expandable: 'billing.credit_reservation',
  }),
  defineRoute({
    operationId: 'extendCreditReservation',
    method: 'post',
    path: '/v1/billing/credit_reservations/{id}/extend',
    tag: 'Billing credits',
    summary: 'Extend a credit reservation',
    description: `Moves a live hold's \`expires_at\` later, while a long unit of work runs: each extension at most ${maxSeconds / 3600} hours from now. An expired, settled or released reservation is \`credit_reservation_unexpected_state\`. The same \`expires_at\` again returns it unchanged. Records \`billing.credit_reservation.updated\`.`,
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: creditReservationId,
    body: extendCreditReservationParams,
    response: creditReservationSchema,
    sdk: 'billing.creditReservations.extend',
    expandable: 'billing.credit_reservation',
  }),
  defineRoute({
    operationId: 'releaseCreditReservation',
    method: 'post',
    path: '/v1/billing/credit_reservations/{id}/release',
    tag: 'Billing credits',
    summary: 'Release a credit reservation',
    description:
      'Returns everything held. A released or expired reservation is returned unchanged; a settled one is `credit_reservation_unexpected_state`. Records `billing.credit_reservation.released`.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: creditReservationId,
    body: releaseCreditReservationParams,
    response: creditReservationSchema,
    sdk: 'billing.creditReservations.release',
    expandable: 'billing.credit_reservation',
  }),
  defineRoute({
    operationId: 'listCreditBalanceTransactions',
    method: 'get',
    path: '/v1/billing/credit_balance_transactions',
    tag: 'Billing credits',
    summary: 'List credit balance transactions',
    description:
      'The credit ledger: every hold, settlement, release and debit, each against one grant.',
    auth: 'service',
    scope: 'payments:read',
    query: listCreditBalanceTransactionsQuery,
    response: listOf(creditBalanceTransactionSchema),
    sdk: 'billing.creditBalanceTransactions.list',
    expandable: 'billing.credit_balance_transaction',
  }),
  defineRoute({
    operationId: 'retrieveCreditBalanceTransaction',
    method: 'get',
    path: '/v1/billing/credit_balance_transactions/{id}',
    tag: 'Billing credits',
    summary: 'Retrieve a credit balance transaction',
    auth: 'service',
    scope: 'payments:read',
    params: creditBalanceTransactionId,
    query: expandOnlyQuery,
    response: creditBalanceTransactionSchema,
    sdk: 'billing.creditBalanceTransactions.retrieve',
    expandable: 'billing.credit_balance_transaction',
  }),
] as const;
