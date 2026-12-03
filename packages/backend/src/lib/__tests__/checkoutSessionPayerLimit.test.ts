/**
 * The bound on a checkout session's anonymous payer routes: a poll is not
 * spent against the 30-requests-per-15-minutes budget of the routes that mint,
 * one session never spends another's, and an address cannot read the gateway
 * flat by rotating session ids.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  createCheckoutSessionPayerLimit,
  isCheckoutSessionPayerRoute,
  SESSION_PAYER_NETWORK_MAX,
  SESSION_PAYER_READ_MAX,
  SESSION_PAYER_WRITE_MAX,
} from '../checkoutSessionPayerLimit';

describe('isCheckoutSessionPayerRoute', () => {
  test.each([
    ['GET', '/v1/checkout_sessions/cs_1/public', true],
    ['POST', '/v1/checkout_sessions/cs_1/public', true],
    ['POST', '/v1/checkout_sessions/cs_1/public/confirm', true],
    ['GET', '/v1/checkout_sessions/cs_1', false],
    ['GET', '/v1/checkout_sessions/cs_1/public/extra', false],
    ['GET', '/v1/payment_links/plink_1/public', false],
    ['DELETE', '/v1/checkout_sessions/cs_1/public', false],
  ])('%s %s -> %s', (method, path, expected) => {
    expect(isCheckoutSessionPayerRoute({ method, path })).toBe(expected);
  });
});

describe('createCheckoutSessionPayerLimit', () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(() => {
    const app = express();
    // One proxy hop, as behind the ALB: `req.ip` is the forwarded client.
    app.set('trust proxy', 1);
    const limit = createCheckoutSessionPayerLimit();
    // Not a gateway path: the contract check on `fetch` would hold a stub to the real answer's shape.
    app.get('/probe/:id', limit, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.post('/probe/:id', limit, (_req, res) => {
      res.status(200).json({ ok: true });
    });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  const call = (method: 'GET' | 'POST', session: string, client: string) =>
    fetch(`${baseUrl}/probe/${session}`, {
      method,
      headers: { 'X-Forwarded-For': client },
    });

  test('a payer polling every 3 seconds for the whole window is never refused', async () => {
    // 15 minutes at 3 s is 300 reads: the budget the 30-request limiter spent in 90 s.
    for (let i = 0; i < 300; i += 1)
      expect((await call('GET', 'cs_a', '203.0.113.1')).status).toBe(200);
  });

  test('reads are refused past their budget with the gateway envelope and a Retry-After', async () => {
    for (let i = 0; i < SESSION_PAYER_READ_MAX; i += 1) await call('GET', 'cs_a', '203.0.113.2');
    const refused = await call('GET', 'cs_a', '203.0.113.2');
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({
      error: { type: 'rate_limit_error', code: 'rate_limited' },
    });
  });

  test("a session's reads never spend its writes, nor another session's reads", async () => {
    for (let i = 0; i < SESSION_PAYER_READ_MAX + 1; i += 1)
      await call('GET', 'cs_a', '203.0.113.3');
    expect((await call('GET', 'cs_a', '203.0.113.3')).status).toBe(429);
    expect((await call('POST', 'cs_a', '203.0.113.3')).status).toBe(200);
    expect((await call('GET', 'cs_b', '203.0.113.3')).status).toBe(200);
  });

  test('writes are bounded far below reads', async () => {
    for (let i = 0; i < SESSION_PAYER_WRITE_MAX; i += 1) {
      expect((await call('POST', 'cs_a', '203.0.113.4')).status).toBe(200);
    }
    expect((await call('POST', 'cs_a', '203.0.113.4')).status).toBe(429);
  });

  test('another client of the same session keeps its own budget', async () => {
    for (let i = 0; i < SESSION_PAYER_READ_MAX + 1; i += 1)
      await call('GET', 'cs_a', '203.0.113.5');
    expect((await call('GET', 'cs_a', '203.0.113.5')).status).toBe(429);
    expect((await call('GET', 'cs_a', '203.0.113.6')).status).toBe(200);
  });

  test('rotating session ids does not escape the per-network bound', async () => {
    for (let i = 0; i < SESSION_PAYER_NETWORK_MAX; i += 1) {
      expect((await call('GET', `cs_${i}`, '203.0.113.7')).status).toBe(200);
    }
    expect((await call('GET', 'cs_next', '203.0.113.7')).status).toBe(429);
    expect((await call('GET', 'cs_next', '203.0.113.8')).status).toBe(200);
  });
});
