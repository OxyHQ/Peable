/**
 * `GET /robots.txt` on the API host: public text, served by the gateway itself,
 * and the same policy peable.to's own file starts with.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createGateway } from '../../server';
import { ROBOTS_POLICY } from '../../lib/robotsPolicy';

const gateway = createGateway();
let base = '';

beforeAll(() => {
  gateway.httpServer.listen(0);
  base = `http://127.0.0.1:${(gateway.httpServer.address() as AddressInfo).port}`;
});

afterAll(() => {
  gateway.io.close();
  gateway.httpServer.close();
});

/** Each `User-agent` group of a robots.txt with its rules. */
const groups = (body: string) =>
  body
    .split(/\n\s*\n/)
    .map((group) => ({
      agents: [...group.matchAll(/^User-agent: (.+)$/gm)].map((match) => match[1]),
      rules: [...group.matchAll(/^(Allow|Disallow): .*$/gm)].map((match) => match[0]),
    }))
    .filter((group) => group.agents.length > 0);

describe('GET /robots.txt', () => {
  test.each(['GET', 'HEAD'])('answers %s with 200 text to anyone, unmetered', async (method) => {
    const response = await fetch(`${base}/robots.txt`, {
      method,
      headers: { Origin: 'https://crawler.example.com' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(response.headers.get('ratelimit-limit')).toBeNull();
    expect(await response.text()).toBe(method === 'GET' ? ROBOTS_POLICY : '');
  });

  test('allows everyone and Google-Extended, and never names Baiduspider or PetalBot', () => {
    const parsed = groups(ROBOTS_POLICY);
    expect(parsed.filter((group) => group.agents.includes('*'))).toEqual([
      { agents: ['*'], rules: ['Allow: /'] },
    ]);
    expect(parsed.filter((group) => group.agents.includes('Google-Extended'))).toEqual([
      { agents: ['Google-Extended'], rules: ['Allow: /'] },
    ]);
    expect(ROBOTS_POLICY).toContain(
      'User-agent: *\nContent-Signal: search=yes,ai-train=no,use=reference\nAllow: /\n',
    );
    expect(ROBOTS_POLICY).not.toMatch(/Baiduspider|PetalBot/i);
    expect(parsed.filter((group) => group.rules.includes('Disallow: /'))).not.toHaveLength(0);
  });

  test("peable.to's file starts with the same policy", () => {
    const site = readFileSync(
      join(import.meta.dir, '../../../../frontend/public/robots.txt'),
      'utf8',
    );
    expect(site.startsWith(ROBOTS_POLICY)).toBe(true);
  });
});
