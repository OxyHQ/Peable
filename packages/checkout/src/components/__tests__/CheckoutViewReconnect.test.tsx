/**
 * A socket that drops AFTER `subscribe` has already resolved.
 *
 * Its own file for the same reason `CheckoutViewFallback.test.tsx` is: it needs
 * a `subscribe` that SUCCEEDS and then hands back a connection-state callback,
 * which is the opposite stub from both neighbours.
 *
 * ## The gap this covers
 *
 * The fallback only ever ran when `subscribe` REJECTED. Once it resolved, a
 * later drop set nothing: `realtimeUnavailable` stayed false, nothing ever
 * read again, and socket.io — which reconnects the transport on its own but
 * replays no frames — silently lost every update emitted during the gap. A
 * payment that settled during a thirty-second blip never reached the page, and
 * the payer watched a snapshot that could no longer change.
 */
import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
import { act, cleanup, render, screen } from '@testing-library/react';
import { intentFixture } from '../../__tests__/intentFixture';
import type { PaymentIntent } from '@peable.to/shared-types';

type ConnectionListener = (state: 'live' | 'lost') => void;

/** The callback `CheckoutView` hands the SDK, captured so a test can fire it. */
let onConnectionChange: ConnectionListener | null = null;
let unsubscribed = 0;

const subscribeMock = mock(
  async (
    _id: string,
    _clientSecret: string,
    _onUpdate: (intent: PaymentIntent) => void,
    onChange?: ConnectionListener,
  ) => {
    onConnectionChange = onChange ?? null;
    return () => {
      unsubscribed += 1;
    };
  },
);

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
      id: 'pi_reconnect1',
      rail: 'faircoin',
      status: 'processing',
      amount: '150000000',
      client_secret: 'pi_reconnect1_secret',
      expires_at: Math.floor((Date.now() + 60_000) / 1000),
      ...overrides,
    },
    chain,
  );
}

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

async function fire(state: 'live' | 'lost'): Promise<void> {
  await act(async () => {
    onConnectionChange?.(state);
  });
  await flush();
}

beforeEach(() => {
  polled = null;
  unsubscribed = 0;
  onConnectionChange = null;
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  cleanup();
  subscribeMock.mockClear();
  getPaymentIntentMock.mockClear();
});

/**
 * The SDK is only useful here if the view actually asks for the reports, so
 * this is the floor under every case below: without a callback passed, every
 * assertion that follows would be about a listener nobody installed.
 */
test('the view subscribes with a connection-state callback', async () => {
  render(<CheckoutView intent={makeIntent()} />);
  await flush();

  expect(subscribeMock).toHaveBeenCalledTimes(1);
  expect(onConnectionChange).toBeInstanceOf(Function);
});

test('a drop after a successful subscribe leaves the return fallback, never a clock', async () => {
  render(<CheckoutView intent={makeIntent()} />);
  await flush();

  // Live: nothing reads, which is the behaviour a working socket must keep.
  await stayOpen();
  await comeBack();
  expect(getPaymentIntentMock).toHaveBeenCalledTimes(0);

  await fire('lost');
  await stayOpen();
  expect(getPaymentIntentMock).toHaveBeenCalledTimes(0);

  polled = makeIntent({ status: 'succeeded' });
  await comeBack();

  expect(getPaymentIntentMock).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Payment complete')).toBeTruthy();
});

/**
 * The ordering, which is the actual fix.
 *
 * socket.io replays nothing, so a transition during the outage exists only in
 * the gateway. Trusting the socket on `'live'` without re-reading would leave
 * the page on a snapshot from before the drop, with no frame coming — a payer
 * stuck on "waiting" for a payment that settled.
 */
test('recovery re-reads the intent rather than trusting the socket', async () => {
  render(<CheckoutView intent={makeIntent()} />);
  await flush();

  await fire('lost');
  // Settled while nothing was listening.
  polled = makeIntent({ status: 'succeeded' });
  await fire('live');

  expect(getPaymentIntentMock).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Payment complete')).toBeTruthy();
});

/** Once that read lands the return fallback stands down: a recovered socket reads nothing more. */
test('after the recovery read, coming back reads nothing', async () => {
  render(<CheckoutView intent={makeIntent()} />);
  await flush();

  await fire('lost');
  polled = makeIntent({ status: 'processing' }, { txid: 'deadbeef', confirmations: 1 });
  await fire('live');

  getPaymentIntentMock.mockClear();
  await stayOpen();
  await comeBack();
  expect(getPaymentIntentMock).toHaveBeenCalledTimes(0);
});

/**
 * A recovery whose re-read fails must leave the return fallback in place: that
 * read is the only thing that would have caught up on the outage.
 */
test('a failed recovery read keeps the return fallback', async () => {
  render(<CheckoutView intent={makeIntent()} />);
  await flush();

  await fire('lost');
  // `polled` is null, so the recovery read rejects.
  await fire('live');
  expect(getPaymentIntentMock).toHaveBeenCalledTimes(1);

  polled = makeIntent({ status: 'succeeded' });
  await comeBack();

  expect(screen.getByText('Payment complete')).toBeTruthy();
});

/** Unmounting still tears the subscription down; none of the above leaks one. */
test('unmounting unsubscribes', async () => {
  const { unmount } = render(<CheckoutView intent={makeIntent()} />);
  await flush();

  unmount();
  expect(unsubscribed).toBe(1);
});
