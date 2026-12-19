/**
 * The refund retrier, against a real database and a fake provider that keeps
 * its refunds by idempotency key — the way Stripe answers a repeated key with
 * the refund it already made.
 *
 * Pinned: a transient failure then a success on the retry is ONE provider
 * refund under ONE key; a provider that made the refund before timing out is
 * found by its `peable_refund_id` and never asked again; a definitive refusal
 * ends the refund `failed`; the backoff schedule on injected time; the alert
 * after five failures and the end of the schedule; two passes at once (and a
 * pass beside an inline resume) send once; a row whose task died between the
 * commit and the call is sent by the retrier.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import type { ProviderMode, ProviderRefundResult } from '../providers/provider';
import { must } from '../../__tests__/helpers/must';

interface Made extends ProviderRefundResult {
  readonly amount: string;
  readonly refundId: string;
}

/** The provider's refunds, by idempotency key. */
const made = new Map<string, Made>();
const calls: { fn: 'refund' | 'findRefund'; key?: string; refundId: string }[] = [];
/**
 * How the next refund calls go, consumed in order (`ok` when empty):
 * `outage` fails before the provider acts, `timeout` after it made the
 * refund, `refuse` is a definitive refusal.
 */
const plan: ('ok' | 'outage' | 'timeout' | 'refuse')[] = [];
/** Resolves a refund call the test is holding open. */
let gate: Promise<void> | null = null;
let counter = 0;

const fakeProvider = {
  id: 'stripe' as const,
  refund: async (request: {
    idempotencyKey: string;
    refundId: string;
    amount: { amount: string };
  }) => {
    calls.push({ fn: 'refund', key: request.idempotencyKey, refundId: request.refundId });
    if (gate) await gate;
    const step = plan.shift() ?? 'ok';
    if (step === 'outage') throw transient('the acquirer is down');
    if (step === 'refuse') {
      throw new ProviderError({
        provider: 'stripe',
        stage: 'refund',
        message: 'Charge has already been refunded.',
        retryable: false,
        code: 'charge_already_refunded',
      });
    }
    const existing = made.get(request.idempotencyKey);
    const refund =
      existing ??
      ({
        providerObjectId: `re_stripe_retry_${++counter}`,
        state: 'succeeded',
        amount: request.amount.amount,
        refundId: request.refundId,
      } satisfies Made);
    made.set(request.idempotencyKey, refund);
    if (step === 'timeout') throw transient('the read timed out');
    return { providerObjectId: refund.providerObjectId, state: refund.state };
  },
  findRefund: async (request: { paymentObjectId: string; refundId: string }) => {
    calls.push({ fn: 'findRefund', refundId: request.refundId });
    const found = [...made.values()].find((refund) => refund.refundId === request.refundId);
    return found ? { providerObjectId: found.providerObjectId, state: found.state } : null;
  },
  createPayment: async () => {
    throw new Error('not used');
  },
  confirm: async () => {
    throw new Error('not used');
  },
  capture: async () => {
    throw new Error('not used');
  },
  cancel: async () => {
    throw new Error('not used');
  },
  getStatus: async () => {
    throw new Error('not used');
  },
  verifyEvent: async () => {
    throw new Error('not used');
  },
};

const realRegistry = await import('../providers/registry');
const { resolveProvider: realResolveProvider, resolveCardProvider: realResolveCardProvider } =
  realRegistry;
// Module mocks outlive the file in a bun run: the fake answers only while this suite runs.
let useFake = false;
mock.module('../providers/registry', () => ({
  ...realRegistry,
  resolveProvider: (id: 'stripe', mode: ProviderMode) =>
    useFake ? fakeProvider : realResolveProvider(id, mode),
  resolveCardProvider: (mode: ProviderMode) =>
    useFake ? fakeProvider : realResolveCardProvider(mode),
}));

const { ProviderError } = await import('../providers/provider');
const {
  createRefund,
  nextRefundAttemptAt,
  reserveRefundIn,
  REFUND_PROVIDER_UNAVAILABLE,
  REFUND_RETRY_ALERT_AFTER,
  REFUND_RETRY_ALERT_MARKER,
  REFUND_RETRY_DELAYS_MS,
  REFUND_RETRY_WINDOW_MS,
} = await import('../refunds/refundService');
const { runRefundRetryPass } = await import('../refunds/refundRetrier');
const { findRefundById, listRefundsForIntent } = await import('../../db/refunds/refundRepository');
const { insertPaymentIntent, linkProviderObject } = await import(
  '../../db/payments/paymentIntentRepository'
);
const { transitionIntent } = await import('../intentTransition');
const { gatewayDb, seedMerchant, storedEvents, useGatewayDatabase } = await import(
  '../../__tests__/helpers/gatewayTestDatabase'
);
const { POSTGRES_TESTS_ENABLED } = await import('../../db/testDatabase');
const { uuidv7 } = await import('@oxy.so/db');

function transient(message: string) {
  return new ProviderError({ provider: 'stripe', stage: 'refund', message, retryable: true });
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Merchant = Awaited<ReturnType<typeof seedMerchant>>;
let merchant: Merchant;
let seq = 0;

async function settledIntent(amount: string) {
  seq += 1;
  const intent = must(
    await insertPaymentIntent(gatewayDb(), {
      publicId: `pi_retry_${String(seq)}`,
      merchantId: merchant.id,
      rail: 'card',
      amount,
      currency: 'EUR',
      network: null,
      address: null,
      provider: 'stripe',
      status: 'requires_payment_method',
      clientSecret: 'cs_x',
      idempotencyKey: uuidv7(),
      metadata: {},
      expiresAt: new Date(Date.now() + 900_000),
    }),
  );
  await linkProviderObject(gatewayDb(), intent.id, 'stripe', `pi_stripe_retry_${String(seq)}`);
  const settled = await transitionIntent(intent.id, {
    from: 'requires_payment_method',
    status: 'succeeded',
  });
  return settled.kind === 'updated' ? settled.row : intent;
}

/** A refund whose first, inline attempt failed transiently: `pending`, one attempt counted. */
async function failedOnce(amount = '1000') {
  const intent = await settledIntent('10000');
  plan.push('outage');
  const { refund } = await createRefund({
    merchantId: merchant.id,
    intent,
    externalRef: `order_retry_${String(seq)}`,
    amount,
  });
  expect(refund).toMatchObject({ status: 'pending', failedAttempts: 1, providerObjectId: null });
  return { intent, refund };
}

/** A pass at the row's own due instant (injected time: nothing waits a real minute). */
async function passAtDue(refundId: string): Promise<number> {
  const row = must(await findRefundById(gatewayDb(), refundId));
  return runRefundRetryPass({ now: must(row.nextActionAt) });
}

const refundCalls = () => calls.filter((call) => call.fn === 'refund');

describe('the retry schedule', () => {
  test('1 min, 5 min, 30 min, 2 h, 6 h, then every 12 h within three days', () => {
    expect(REFUND_RETRY_DELAYS_MS).toEqual([
      MINUTE,
      5 * MINUTE,
      30 * MINUTE,
      2 * HOUR,
      6 * HOUR,
      12 * HOUR,
      12 * HOUR,
      12 * HOUR,
      12 * HOUR,
      12 * HOUR,
    ]);
    const total = REFUND_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeLessThanOrEqual(REFUND_RETRY_WINDOW_MS);
    expect(total + 12 * HOUR).toBeGreaterThan(REFUND_RETRY_WINDOW_MS);
    const at = new Date('2027-01-01T00:00:00Z');
    expect(nextRefundAttemptAt(1, at)?.getTime()).toBe(at.getTime() + MINUTE);
    expect(nextRefundAttemptAt(REFUND_RETRY_DELAYS_MS.length + 1, at)).toBeNull();
  });
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('the refund retrier', () => {
  useGatewayDatabase();

  beforeAll(async () => {
    useFake = true;
    merchant = await seedMerchant({
      webhookUrl: 'https://merchant.example/hooks',
      webhookSecret: 'whsec_retry',
    });
  });

  beforeEach(() => {
    made.clear();
    calls.length = 0;
    plan.length = 0;
    gate = null;
  });

  afterAll(() => {
    useFake = false;
  });

  test('a transient failure then a success on the retry: one provider refund, one key', async () => {
    const { intent, refund } = await failedOnce();
    // Not due yet: a pass before the minute claims nothing.
    expect(await runRefundRetryPass({ now: new Date(Date.now() + 30_000) })).toBe(0);
    expect(refundCalls()).toHaveLength(1);

    expect(await passAtDue(refund.id)).toBe(1);
    const after = must(await findRefundById(gatewayDb(), refund.id));
    expect(after).toMatchObject({
      status: 'succeeded',
      nextActionAt: null,
      failedAttempts: 1,
      failureCode: null,
    });
    // Two sends, the same key; one refund at the provider.
    expect(refundCalls().map((call) => call.key)).toEqual([
      `re:${refund.publicId}`,
      `re:${refund.publicId}`,
    ]);
    expect(made.size).toBe(1);
    expect(after.providerObjectId).toBe(must([...made.values()][0]).providerObjectId);
    const types = (await storedEvents({ paymentIntentId: intent.id })).map(({ row }) => row.type);
    expect(types.filter((type) => type.startsWith('refund.'))).toEqual([
      'refund.created',
      'refund.updated',
    ]);
    expect(types).toContain('charge.refunded');
    // Nothing more is due.
    expect(await runRefundRetryPass({ now: new Date(Date.now() + 10 * 86_400_000) })).toBe(0);
  });

  test('a provider that made the refund before timing out is asked, not sent to again', async () => {
    const intent = await settledIntent('10000');
    plan.push('timeout');
    const { refund } = await createRefund({
      merchantId: merchant.id,
      intent,
      externalRef: 'order_timed_out',
      amount: '2500',
    });
    expect(refund.status).toBe('pending');
    expect(made.size).toBe(1);

    await passAtDue(refund.id);
    expect(must(await findRefundById(gatewayDb(), refund.id)).status).toBe('succeeded');
    // Found by its `peable_refund_id` (past the provider's 24-hour key window
    // a re-send would be a second refund): the refund was sent once.
    expect(calls.map((call) => call.fn)).toEqual(['refund', 'findRefund']);
    expect(made.size).toBe(1);
  });

  test('a definitive refusal on the retry ends it failed, with nothing more scheduled', async () => {
    const { intent, refund } = await failedOnce();
    plan.push('refuse');
    await passAtDue(refund.id);
    const after = must(await findRefundById(gatewayDb(), refund.id));
    expect(after).toMatchObject({ status: 'failed', nextActionAt: null, providerObjectId: null });
    expect(after.failureCode).toContain('already been refunded');
    const types = (await storedEvents({ paymentIntentId: intent.id })).map(({ row }) => row.type);
    expect(types).toContain('refund.failed');
    expect(await runRefundRetryPass({ now: new Date(Date.now() + 10 * 86_400_000) })).toBe(0);
  });

  test('backs off on the schedule, alerts after five failures and once more when spent', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => undefined);
    const warnings = spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { intent, refund } = await failedOnce();
      const gaps: number[] = [];
      for (let attempt = 2; attempt <= REFUND_RETRY_DELAYS_MS.length + 1; attempt += 1) {
        const before = must(await findRefundById(gatewayDb(), refund.id));
        const due = must(before.nextActionAt);
        // A minute early claims nothing.
        expect(await runRefundRetryPass({ now: new Date(due.getTime() - MINUTE) })).toBe(0);
        plan.push('outage');
        expect(await runRefundRetryPass({ now: due })).toBe(1);
        const after = must(await findRefundById(gatewayDb(), refund.id));
        expect(after.failedAttempts).toBe(attempt);
        expect(after.status).toBe('pending');
        if (after.nextActionAt) gaps.push(after.nextActionAt.getTime() - due.getTime());

        if (attempt < REFUND_RETRY_ALERT_AFTER) expect(after.failureCode).toBeNull();
        else expect(after.failureCode).toBe(REFUND_PROVIDER_UNAVAILABLE);
      }
      // The gaps after attempts 2…10; the eleventh schedules nothing.
      expect(gaps).toEqual(REFUND_RETRY_DELAYS_MS.slice(1));
      const spent = must(await findRefundById(gatewayDb(), refund.id));
      expect(spent.nextActionAt).toBeNull();
      expect(await runRefundRetryPass({ now: new Date(Date.now() + 30 * 86_400_000) })).toBe(0);
      expect(made.size).toBe(0);

      // Two operator alerts, each one structured line with the stable marker.
      const alerts = errors.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.includes(REFUND_RETRY_ALERT_MARKER))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(alerts.map((alert) => [alert.stage, alert.failed_attempts])).toEqual([
        ['alert', REFUND_RETRY_ALERT_AFTER],
        ['exhausted', REFUND_RETRY_DELAYS_MS.length + 1],
      ]);
      expect(alerts[0]).toMatchObject({ refund: refund.publicId, payment_intent: intent.publicId });

      // The merchant is told once, through the fields it already has.
      const updated = (await storedEvents({ paymentIntentId: intent.id, type: 'refund.updated' }))
        .map(({ event }) => event.data)
        .filter((data) => (data.object as { id: string }).id === refund.publicId);
      expect(updated).toHaveLength(1);
      expect(updated[0]).toMatchObject({
        object: { status: 'pending', failure_code: REFUND_PROVIDER_UNAVAILABLE },
        previous_attributes: { failure_code: null },
      });

      // The provider comes back and the merchant asks again: sent, and the code clears.
      const resumed = await createRefund({
        merchantId: merchant.id,
        intent,
        externalRef: must(refund.externalRef),
        amount: refund.amount,
      });
      expect(resumed.refund).toMatchObject({ status: 'succeeded', failureCode: null });
      expect(made.size).toBe(1);
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
  });

  test('two passes at once send a due refund once', async () => {
    const { refund } = await failedOnce();
    let open: () => void = () => undefined;
    gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const due = must(must(await findRefundById(gatewayDb(), refund.id)).nextActionAt);
    const first = runRefundRetryPass({ now: due });
    // The first pass holds the row (its call is held open): the second finds nothing to claim,
    // and neither does a merchant's resume of the same reference.
    while (refundCalls().length < 2) await Bun.sleep(5);
    const second = await runRefundRetryPass({ now: due });
    const resume = await createRefund({
      merchantId: merchant.id,
      intent: must(await settledIntentOf(refund.paymentIntentId)),
      externalRef: must(refund.externalRef),
      amount: refund.amount,
    });
    expect(resume).toMatchObject({ created: false, refund: { status: 'pending' } });
    open();
    expect(await first).toBe(1);
    expect(second).toBe(0);
    expect(refundCalls()).toHaveLength(2);
    expect(made.size).toBe(1);
    expect(must(await findRefundById(gatewayDb(), refund.id)).status).toBe('succeeded');
  });

  test('a refund whose task died between the commit and the call is sent by the retrier', async () => {
    const intent = await settledIntent('10000');
    // The withdrawal's shape: the row in the caller's transaction, the call after — never made.
    const reserved = await gatewayDb().transaction((tx) =>
      reserveRefundIn(tx, {
        merchantId: merchant.id,
        intent,
        externalRef: 'order_orphan',
        amount: '700',
      }),
    );
    expect(reserved.nextActionAt).not.toBeNull();
    expect(await passAtDue(reserved.id)).toBe(1);
    expect(must(await findRefundById(gatewayDb(), reserved.id)).status).toBe('succeeded');
    expect(refundCalls().map((call) => call.key)).toEqual([`re:${reserved.publicId}`]);
    expect(await listRefundsForIntent(gatewayDb(), intent.id)).toHaveLength(1);
  });
});

async function settledIntentOf(paymentIntentId: string) {
  const { findIntentById } = await import('../../db/payments/paymentIntentRepository');
  return findIntentById(gatewayDb(), paymentIntentId);
}
