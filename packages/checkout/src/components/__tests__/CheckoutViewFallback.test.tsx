import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import { intentFixture } from '../../__tests__/intentFixture';
import type { PaymentIntent } from '@peable.to/shared-types';

// Separate file from `CheckoutView.test.tsx` because it needs the OPPOSITE
// stub: a `subscribe` that rejects, so the degraded REST path is what runs.
const subscribeMock = mock(async () => {
  throw new Error('websocket refused');
});
let polled: PaymentIntent | null = null;
const getPaymentIntentMock = mock(async () => {
  if (!polled) throw new Error('gateway unreachable');
  return polled;
});

mock.module('../../lib/intentClient', () => ({
  getPaymentIntent: getPaymentIntentMock,
  subscribe: subscribeMock,
  submitTx: mock(async () => {
    throw new Error('not used by CheckoutView');
  }),
  /**
   * Present because `mock.module` replaces the WHOLE module, process-wide.
   *
   * A factory that omits an export makes every OTHER file importing it fail
   * with `Export named 'x' not found` — and which file that is depends on bun's
   * run order, so the symptom appears in a file that never mentioned the name.
   * Throwing rather than stubbing keeps it honest: nothing here renders a card
   * form, so a call would be a surprise worth seeing.
   */
  getClientAction: mock(async () => {
    throw new Error('getClientAction is not exercised by this suite');
  }),
}));

const { CheckoutView } = await import('../CheckoutView');

/** Long enough that any interval a view had started would have fired many times. */
const QUIET_FOR_MS = 15 * 60 * 1000;

function makeIntent(
  overrides: Partial<PaymentIntent> = {},
  chain: Partial<NonNullable<PaymentIntent['faircoin']>> = { txid: 'deadbeef' },
): PaymentIntent {
  return intentFixture(
    {
      id: 'pi_fallback1',
      rail: 'faircoin',
      status: 'processing',
      amount: '150000000',
      client_secret: 'pi_fallback1_secret',
      expires_at: Math.floor((Date.now() + 60_000) / 1000),
      ...overrides,
    },
    chain,
  );
}

/**
 * Drain the microtask queue inside `act`. Timers are faked, but promise jobs
 * are not — the rejected `subscribe` and each poll's `then` settle here.
 */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function stayOpen(): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(QUIET_FOR_MS);
  });
  await flush();
}

/** The payer coming back to the tab, a real visibility change. */
async function comeBack(): Promise<void> {
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await flush();
}

beforeEach(() => {
  polled = null;
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  cleanup();
  subscribeMock.mockClear();
  getPaymentIntentMock.mockClear();
});

test('a failed subscribe asks for nothing on a clock; the payer coming back reads once', async () => {
  render(<CheckoutView intent={makeIntent()} />);
  await flush();
  await stayOpen();

  // Handing over to the return fallback costs no request, however long the tab stays open.
  expect(getPaymentIntentMock).toHaveBeenCalledTimes(0);

  polled = makeIntent({ status: 'succeeded' });
  await comeBack();

  expect(getPaymentIntentMock).toHaveBeenCalledTimes(1);
  // The page moved off the frozen snapshot with no refresh from the payer.
  expect(screen.getByText('Payment complete')).toBeTruthy();
});

test('a terminal intent asks for nothing, not even on return', async () => {
  render(<CheckoutView intent={makeIntent({ status: 'succeeded' })} />);
  await flush();
  await stayOpen();
  await comeBack();

  expect(getPaymentIntentMock).toHaveBeenCalledTimes(0);
  expect(subscribeMock).toHaveBeenCalledTimes(0);
});

test('a failed read is not retried by the page itself', async () => {
  render(<CheckoutView intent={makeIntent()} />);
  await flush();

  // `polled` is null, so the read the return causes rejects.
  await comeBack();
  expect(getPaymentIntentMock).toHaveBeenCalledTimes(1);
  await stayOpen();
  expect(getPaymentIntentMock).toHaveBeenCalledTimes(1);
});

test('a successful subscribe never reads, not even on return', async () => {
  subscribeMock.mockImplementationOnce(
    (async () => () => undefined) as unknown as typeof subscribeMock,
  );
  render(<CheckoutView intent={makeIntent()} />);
  await flush();
  await stayOpen();
  await comeBack();

  expect(getPaymentIntentMock).toHaveBeenCalledTimes(0);
});
