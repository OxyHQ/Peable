import { z } from 'zod';
import { defineObject, type Expand } from '../../common/objects';
import { amount, currency, livemode, unixSeconds } from '../../common/primitives';
import { defineRoute } from '../../route';
import { immediatePerformanceAcceptanceSchema } from '../checkout/shared';

/**
 * The EU right of withdrawal (ADR 0027 D9), a Peable extension: Stripe has
 * none. Peable carries it out for every merchant's consumer sales of digital
 * content and services: within 14 days a subscription is cancelled at once and
 * its first period refunded (pro rata for the time served when the payer asked
 * for immediate performance, in full otherwise), with the credit note and the
 * tax reversal; a one-time purchase is refunded in full unless the payer asked
 * for immediate performance, which waived the right once delivered.
 */

/** A withdrawal (`wdr_…`): what Peable did when the payer withdrew. */
export const withdrawalSchema = defineObject(
  'withdrawal',
  'Withdrawal',
  z
    .object({
      id: z.string(),
      object: z.literal('withdrawal'),
      livemode,
      subscription: z
        .string()
        .nullable()
        .describe(
          'The subscription (`sub_…`) withdrawn from, now cancelled; `null` for a one-time purchase.',
        ),
      checkout_session: z
        .string()
        .nullable()
        .describe('The one-time purchase (`cs_…`) withdrawn from; `null` for a subscription.'),
      payment_intent: z.string().describe('The payment (`pi_…`) refunded.'),
      invoice: z
        .string()
        .nullable()
        .describe("A subscription's first paid invoice (`in_…`), the one credited."),
      credit_note: z
        .string()
        .nullable()
        .describe(
          'The credit note (`cn_…`) issued against `invoice`; `null` for a one-time purchase or a zero refund.',
        ),
      refund: z
        .string()
        .nullable()
        .describe(
          'The refund (`re_…`); its own `status` says whether the money went back. `null` when nothing is owed.',
        ),
      amount: amount.describe(
        'What is refunded, in `currency`: pro rata for the time not yet served when `immediate_performance` is set, the whole payment otherwise; less anything already refunded on it.',
      ),
      currency,
      immediate_performance: immediatePerformanceAcceptanceSchema
        .nullable()
        .describe("The payer's immediate-performance request the refund was computed with."),
      created: unixSeconds.describe('When the payer withdrew.'),
    })
    .strict(),
  {
    examples: [
      {
        id: 'wdr_0193b8f2c1a87d3e9f60',
        object: 'withdrawal',
        livemode: false,
        subscription: 'sub_0193b8f2c1a87d3e9f4b',
        checkout_session: null,
        payment_intent: 'pi_0193b8f2c1a87d3e9f4c',
        invoice: 'in_0193b8f2c1a87d3e9f4d',
        credit_note: 'cn_0193b8f2c1a87d3e9f4e',
        refund: 're_0193b8f2c1a87d3e9f4f',
        amount: '766',
        currency: 'EUR',
        immediate_performance: { terms_version: '2026-12-01', accepted_at: 1793750400 },
        created: 1793923200,
      },
    ],
  },
);
export type Withdrawal = Expand<z.output<typeof withdrawalSchema>>;

declare module '../../common/objects' {
  interface ObjectMap {
    withdrawal: Withdrawal;
  }
}

/** `POST /v1/subscriptions/{id}/withdraw` and `POST /v1/checkout_sessions/{id}/withdraw` take nothing. */
export const withdrawParams = z.object({}).strict();
export type WithdrawParams = z.input<typeof withdrawParams>;

export const withdrawalRoutes = [
  defineRoute({
    operationId: 'withdrawSubscription',
    method: 'post',
    path: '/v1/subscriptions/{id}/withdraw',
    tag: 'Subscriptions',
    summary: 'Withdraw from a subscription (EU right of withdrawal)',
    description:
      "Within 14 days of the subscription's first paid invoice: cancels it now (no proration invoice), refunds that invoice's payment (pro rata by the time served if the payer asked for immediate performance, in full otherwise, rounded once in the currency's base unit) and issues the credit note with its tax reversal, in one operation. 409 `withdrawal_window_closed` after the window, `withdrawal_refund_unavailable` for a FairCoin payment. Repeating it answers the same withdrawal and finishes a refund an outage interrupted. A Peable extension (ADR 0027 D9).",
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: { id: 'The subscription (`sub_…`).' },
    body: withdrawParams,
    response: withdrawalSchema,
    sdk: 'subscriptions.withdraw',
  }),
  defineRoute({
    operationId: 'withdrawCheckoutSession',
    method: 'post',
    path: '/v1/checkout_sessions/{id}/withdraw',
    tag: 'Checkout Sessions',
    summary: 'Withdraw from a one-time purchase (EU right of withdrawal)',
    description:
      'A paid `payment`-mode session, within 14 days of its payment: refunds the payment in full, with its tax reversal. 409 `withdrawal_waived` when the payer asked for immediate performance (`consent.immediate_performance`): delivered digital content has no withdrawal. Repeating it answers the same withdrawal. A Peable extension (ADR 0027 D9); anything the purchase granted in your app is yours to take back.',
    auth: 'service',
    scope: 'payments:write',
    idempotent: true,
    params: { id: 'The Checkout Session (`cs_…`).' },
    body: withdrawParams,
    response: withdrawalSchema,
    sdk: 'checkout.sessions.withdraw',
  }),
] as const;
