// Isolated process: presentation mocks and DOM globals must never leak into headless SDK tests.
// The sheet reads its order ONCE and then only when told: the gateway's push for the payment, or
// the payer coming back. It never asks on a clock, and an ended order asks nothing at all.
import type { CheckoutSessionPublic, PaymentIntent } from '@peable.to/shared-types';
import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import { Window } from 'happy-dom';
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { publicSessionFixture } from './checkoutFixture';
import { cardIntentFixture } from './intentFixture';

const window = new Window();
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  IS_REACT_ACT_ENVIRONMENT: true,
});

mock.module('react-native', () => ({
  Platform: { OS: 'web' },
  Linking: { openURL: async () => {} },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));
for (const name of ['button', 'text-field', 'card-form', 'loading', 'typography']) {
  mock.module(`@oxy.so/bloom/${name}`, () => ({
    Button: () => null,
    TextFieldInput: () => null,
    CardFormCountry: () => null,
    CardFormPostcode: () => null,
    Loading: () => null,
    Text: () => null,
  }));
}
mock.module('../../src/ui/PeableCheckoutSheet', () => ({
  PeableCheckoutSheet: () => createElement('div', { 'data-sheet': true }),
}));
mock.module('../../src/ui/CheckoutPreparationFields', () => ({
  CheckoutPreparationFields: () => null,
}));
mock.module('../../src/ui/PeableProviderFields', () => ({ PeableProviderFields: () => null }));
mock.module('../../src/ui/PeableWalletButtons', () => ({ PeableWalletButtons: () => null }));

// ---- a fake gateway that counts every request and holds the push channel ----
const requests = { session: 0, intent: 0, update: 0, confirm: 0, subscribe: 0, unsubscribe: 0 };
let session: CheckoutSessionPublic;
let intent: PaymentIntent;
let pushIntent: (next: PaymentIntent) => void = () => {};
let connection: (state: 'live' | 'lost') => void = () => {};
let subscribeFails = false;
let readFails = false;
mock.module('../../src/browser/payerClient', () => ({
  createPeableCheckout: () => ({
    getCheckoutSession: async () => {
      requests.session++;
      if (readFails) throw new Error('rate limited');
      return session;
    },
    getPaymentIntent: async () => {
      requests.intent++;
      return intent;
    },
    updateCheckoutSession: async () => {
      requests.update++;
      return session;
    },
    confirmCheckoutSession: async () => {
      requests.confirm++;
      return session;
    },
    getClientAction: async () => ({}),
    subscribe: async (
      _id: string,
      _secret: string,
      onUpdate: (next: PaymentIntent) => void,
      onConnection: (state: 'live' | 'lost') => void,
    ) => {
      if (subscribeFails) throw new Error('realtime unavailable');
      requests.subscribe++;
      pushIntent = onUpdate;
      connection = onConnection;
      return { unsubscribe: () => requests.unsubscribe++ };
    },
  }),
}));

// Any interval the sheet starts is a poll: record every one and every long timeout.
const intervals: number[] = [];
const longTimeouts: number[] = [];
const nativeSetInterval = globalThis.setInterval;
const nativeSetTimeout = globalThis.setTimeout;
globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
  intervals.push(Number(args[1] ?? 0));
  return nativeSetInterval(...args);
}) as typeof setInterval;
globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
  if (Number(args[1] ?? 0) >= 1000) longTimeouts.push(Number(args[1]));
  return nativeSetTimeout(...args);
}) as typeof setTimeout;

let clock = 1_000_000;
Date.now = () => clock;
const comeBack = () => {
  document.dispatchEvent(new window.Event('visibilitychange') as unknown as Event);
};

const { PeableSheetCheckout } = await import('../../src/ui/PeableSheetCheckout');

const sessionId = 'cs_0123456789abcdef01234567';
const source = {
  type: 'checkout_session' as const,
  id: sessionId,
  clientSecret: `${sessionId}_secret_0123456789abcdef`,
};
const card = (overrides: Partial<PaymentIntent> = {}) =>
  cardIntentFixture({
    id: 'pi_0123456789abcdef01234567',
    client_secret: 'pi_0123456789abcdef01234567_secret_x',
    status: 'requires_action',
    ...overrides,
  });
const open = (overrides: Partial<CheckoutSessionPublic> = {}): CheckoutSessionPublic => ({
  ...publicSessionFixture,
  id: sessionId,
  status: 'open',
  payment_status: 'unpaid',
  payment_intent: null,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  ...overrides,
});

const settled: string[] = [];
const unavailable: string[] = [];
let root = createRoot(document.createElement('div'));
function props(extra: Record<string, unknown> = {}) {
  return {
    source,
    onSettled: (settlement: string) => settled.push(settlement),
    onUnavailable: (reason: string) => unavailable.push(reason),
    onClose: () => {},
    ...extra,
  };
}
async function render(extra: Record<string, unknown> = {}) {
  await act(async () => {
    root.render(createElement(PeableSheetCheckout, props(extra) as never));
  });
}
async function flush() {
  await act(async () => {
    await new Promise((resolve) => nativeSetTimeout(resolve, 0));
  });
}
async function reset() {
  await act(async () => root.unmount());
  root = createRoot(document.createElement('div'));
  for (const key of Object.keys(requests) as (keyof typeof requests)[]) requests[key] = 0;
  settled.length = 0;
  unavailable.length = 0;
  pushIntent = () => {};
  connection = () => {};
  subscribeFails = false;
  readFails = false;
}
const total = () => requests.session + requests.intent;

// 1. An open order with no payment: ONE read, no interval, no request however long it stays open.
session = open();
await render();
await flush();
assert.equal(requests.session, 1);
assert.equal(requests.subscribe, 0);
assert.deepEqual(intervals, [], 'the sheet must not start an interval');
clock += 15 * 60 * 1000;
await flush();
assert.equal(requests.session, 1, 'minutes later, still one read');

// 2. New props objects every render are the same order: no read, no resubscription.
for (let i = 0; i < 5; i++)
  await render({
    messages: { 'x.y': String(i) },
    expected: undefined,
    accountSummary: { name: `n${i}` },
  });
await flush();
assert.equal(requests.session, 1, 'unstable props must not re-read');
await reset();

// 3. A payment exists: subscribe once; a push re-reads the session once per distinct change.
session = open({ payment_intent: card() });
await render();
await flush();
assert.equal(requests.session, 1);
assert.equal(requests.subscribe, 1);
await act(async () => pushIntent(card({ status: 'processing' })));
await flush();
assert.equal(requests.session, 2, 'one re-read for the push');
await act(async () => pushIntent(card({ status: 'processing' })));
await flush();
assert.equal(requests.session, 2, 'the same news is not read twice');
assert.deepEqual(intervals, []);

// 4. Returning to the page reads once, never twice inside the gap, and again after it.
clock += 10_000;
await act(async () => comeBack());
await flush();
assert.equal(requests.session, 3);
await act(async () => comeBack());
await flush();
assert.equal(requests.session, 3, 'a second return inside the gap is ignored');
clock += 10_000;
await act(async () => comeBack());
await flush();
assert.equal(requests.session, 4);

// 5. The channel coming back after an outage reads once (nothing replays).
await act(async () => connection('lost'));
await flush();
assert.equal(requests.session, 4, 'losing the channel asks for nothing');
await act(async () => connection('live'));
await flush();
assert.equal(requests.session, 5);

// 6. The payment succeeds: the push re-reads once, the order ends, the channel closes, nothing more.
session = open({
  status: 'complete',
  payment_status: 'paid',
  payment_intent: card({ status: 'succeeded' }),
});
await act(async () => pushIntent(card({ status: 'succeeded' })));
await flush();
assert.equal(requests.session, 6);
assert.deepEqual(settled, ['complete']);
assert.equal(requests.unsubscribe, 1, 'an ended order closes its channel');
const after = total();
clock += 60 * 60 * 1000;
await act(async () => comeBack());
await act(async () => pushIntent(card({ status: 'succeeded' })));
await flush();
assert.equal(total(), after, 'an ended order asks for nothing');
await reset();

// 7. Realtime unavailable: no loop, no retry; the payer's return is the one fallback.
subscribeFails = true;
session = open({ payment_intent: card() });
await render();
await flush();
clock += 10_000;
await flush();
assert.equal(requests.session, 1);
await act(async () => comeBack());
await flush();
assert.equal(requests.session, 2);
assert.deepEqual(intervals, []);
await reset();

// 8. A single payment is the pushed intent itself: one GET on open, then no GET at all.
intent = card({ status: 'requires_action' });
await render({
  source: { type: 'payment_intent', id: intent.id, clientSecret: intent.client_secret },
  order: { merchant: 'Fixture', items: [] },
});
await flush();
assert.equal(requests.intent, 1);
assert.equal(requests.subscribe, 1);
await act(async () => pushIntent(card({ status: 'succeeded' })));
await flush();
assert.equal(requests.intent, 1, 'the push is the answer; no read follows it');
assert.deepEqual(settled, ['complete']);
assert.equal(requests.unsubscribe, 1);
await reset();

// 9. The first read failing makes the order unavailable, once, and nothing retries it.
readFails = true;
session = open();
await render();
await flush();
clock += 60 * 60 * 1000;
await act(async () => comeBack());
await flush();
assert.deepEqual(unavailable, ['unreadable']);
assert.equal(requests.session, 1);
assert.deepEqual(intervals, []);
await reset();
globalThis.setInterval = nativeSetInterval;
globalThis.setTimeout = nativeSetTimeout;
console.log('Sheet without polling: passed');
await window.happyDOM.close();
