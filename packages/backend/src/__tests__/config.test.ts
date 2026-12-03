import { test, expect } from 'bun:test';
import { loadConfig } from '../config';

/**
 * `DATABASE_URL` is REQUIRED, so every fixture below carries it — these tests
 * are about other variables, and an env without it would fail on a refusal
 * that has nothing to do with what they assert. The value is never connected
 * to; `loadConfig` is pure over its argument.
 */
const DB = { DATABASE_URL: 'postgres://peable:peable@localhost:5432/peable' };

/**
 * The environment carries credentials and the per-mode Stripe account pins,
 * nothing else. These are the values production ran on when its endpoints,
 * ports and gates stopped being variables — the cleanup must not move them.
 */
test('endpoints, port and gates are constants, whatever the environment says', () => {
  const stray = {
    ...DB,
    PORT: '9999',
    OXY_API_URL: 'https://elsewhere.example',
    EXPLORER_BASE_URL: 'https://elsewhere.example',
    PEABLE_CHECKOUT_BASE_URL: 'https://elsewhere.example',
    PEABLE_ORBIT_BASE_URL: 'https://elsewhere.example',
    PEABLE_API_BASE_URL: 'https://elsewhere.example',
    PEABLE_CONNECT_ONBOARDING_BASE_URL: 'https://elsewhere.example',
    PEABLE_SOCIAL_PAY_NETWORK: 'testnet',
    ORBIT_THIRD_PARTY_LIVE_PAYMENTS: 'false',
    ORBIT_FEE_PERCENT_BPS: '250',
    ORBIT_FEE_FIXED: 'EUR:25',
    OXY_FILE_RECONCILIATION_MODE: 'off',
    STRIPE_ENABLED: 'false',
  };
  for (const env of [DB, stray]) {
    const config = loadConfig(env);
    expect(config.port).toBe(3001);
    expect(config.oxyApiUrl).toBe('https://api.oxy.so');
    expect(config.explorerBaseUrl).toBe('https://explorer.fairco.in');
    expect(config.checkoutBaseUrl).toBe('https://checkout.peable.to');
    expect(config.orbitBaseUrl).toBe('https://orbit.peable.to');
    expect(config.apiBaseUrl).toBe('https://api.peable.to');
    expect(config.connectOnboardingBaseUrl).toBe('https://peable.to/connect');
    expect(config.socialPayNetwork).toBe('mainnet');
    expect(config.orbit).toEqual({
      thirdPartyLivePayments: true,
      defaultFeePercentBps: 0,
      defaultFeeFixed: {},
    });
    expect(config.oxyFiles.reconciliationMode).toBe('apply');
  }
});

test('Oxy Files: the webhook secrets are the only variables the file events read', () => {
  expect(loadConfig({ ...DB }).oxyFiles).toEqual({
    webhookSecret: undefined,
    webhookSecretPrevious: undefined,
    reconciliationMode: 'apply',
  });
  expect(loadConfig({ ...DB, OXY_FILES_WEBHOOK_SECRET: ' whsec_x ' }).oxyFiles.webhookSecret).toBe(
    'whsec_x',
  );
});

test('the browsers Pay with Peable runs in are admitted, and exactly these in production', () => {
  // Production's list before it stopped being a variable: peable.to,
  // checkout.peable.to and dashboard.peable.to, plus the built-in ones.
  const production = [
    'https://peable.to',
    'https://checkout.peable.to',
    'https://orbit.peable.to',
    'https://dashboard.peable.to',
    'https://mention.earth',
    'https://mention.org',
    'https://mercaria.co',
    'https://dashboard.mercaria.co',
  ];
  for (const nodeEnv of [undefined, 'production', 'test']) {
    expect(loadConfig({ ...DB, NODE_ENV: nodeEnv }).allowedOrigins.sort()).toEqual(
      [...production].sort(),
    );
  }
  // A variable no longer adds an origin.
  expect(
    loadConfig({ ...DB, PEABLE_ALLOWED_ORIGINS: 'https://evil.example' }).allowedOrigins,
  ).not.toContain('https://evil.example');
});

test('only a development server admits the local Expo web hosts', () => {
  const origins = loadConfig({ ...DB, NODE_ENV: 'development' }).allowedOrigins;
  expect(origins).toContain('http://localhost:8081');
  expect(origins).toContain('http://localhost:8082');
  expect(origins).toContain('https://peable.to');
  for (const nodeEnv of [undefined, '', 'production', 'test', 'staging']) {
    expect(
      loadConfig({ ...DB, NODE_ENV: nodeEnv }).allowedOrigins.some((o) => o.includes('localhost')),
    ).toBe(false);
  }
});

test('DATABASE_URL is the one variable the service cannot boot without', () => {
  expect(() => loadConfig({})).toThrow('DATABASE_URL');
  expect(() => loadConfig({ DATABASE_URL: '   ' })).toThrow('DATABASE_URL');
});

const LIVE = {
  STRIPE_SECRET_KEY_LIVE: 'rk_live_x',
  STRIPE_PUBLISHABLE_KEY_LIVE: 'pk_live_x',
  STRIPE_WEBHOOK_SECRET_LIVE: 'whsec_a',
  STRIPE_CONNECT_WEBHOOK_SECRET_LIVE: 'whsec_b',
  STRIPE_ACCOUNT_ID_LIVE: 'acct_123',
};

test('the card rail needs no flag: a mode with its key and both endpoint secrets is on', () => {
  const live = loadConfig({ ...DB, ...LIVE }).stripe.live;
  expect(live?.cardRail).toBe(true);
  expect(live?.accountId).toBe('acct_123');
  // The retired switch neither turns a complete mode off nor a partial one on.
  expect(loadConfig({ ...DB, ...LIVE, STRIPE_ENABLED: 'false' }).stripe.live?.cardRail).toBe(true);
  const { STRIPE_CONNECT_WEBHOOK_SECRET_LIVE: _omitted, ...partial } = LIVE;
  expect(loadConfig({ ...DB, ...partial, STRIPE_ENABLED: 'true' }).stripe.live?.cardRail).toBe(
    false,
  );
  expect(loadConfig({ ...DB }).stripe).toEqual({ test: undefined, live: undefined });
});

test('the account pin is read per mode only; the unsuffixed alias is gone', () => {
  const config = loadConfig({
    ...DB,
    ...LIVE,
    STRIPE_ACCOUNT_ID_LIVE: undefined,
    STRIPE_ACCOUNT_ID: 'acct_alias',
  });
  expect(config.stripe.live?.accountId).toBeUndefined();
});

test('a key whose prefix names the other mode still refuses to boot', () => {
  expect(() => loadConfig({ ...DB, STRIPE_SECRET_KEY_TEST: 'rk_live_x' })).toThrow(
    'STRIPE_SECRET_KEY_TEST',
  );
  expect(() => loadConfig({ ...DB, ...LIVE, STRIPE_PUBLISHABLE_KEY_LIVE: 'pk_test_x' })).toThrow(
    'STRIPE_PUBLISHABLE_KEY_LIVE',
  );
});
