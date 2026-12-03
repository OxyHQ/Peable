import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** AWS SSM owns runtime credentials. Deployment must never copy them from GitHub.
 * Every config variable still requires an explicit infrastructure classification;
 * actual task references and parameter existence are verified by oxy-infra rollout.
 */
/** The repo root: `packages/backend/src/db/__tests__` is five deep. */
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const WORKFLOW = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'deploy-aws.yml'), 'utf8');
const CONFIG = readFileSync(join(REPO_ROOT, 'packages', 'backend', 'src', 'config.ts'), 'utf8');

const INFRA_CONFIGURATION: Readonly<Record<string, string>> = {
  // The only plain (non-secret) variables the config reads. Every other former
  // deployment setting — ports, origins, endpoints, release gates, defaults —
  // is a constant in `config.ts`, so it cannot drift from what was reviewed.
  STRIPE_ACCOUNT_ID_TEST: 'explicit expected test provider business account identity',
  STRIPE_ACCOUNT_ID_LIVE: 'explicit expected live provider business account identity',
  NODE_ENV: 'selects the development-only CORS origins; the image sets it to production',
};

/**
 * Source with comments removed.
 *
 * Not fussiness: `config.ts`'s own docblock contains the sentence "no
 * `process.env.X!`", and scanning the raw file reports a variable named `X` that
 * nothing reads. A gate whose first run fails on its own prose is a gate people
 * learn to widen rather than trust.
 *
 * Block comments go wholesale; for line comments only WHOLE-LINE ones are
 * dropped (`//` or a leading `*`), because a trailing `//` rule would cut a line
 * at the first `https://` and take real code with it.
 */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trimStart();
      return !trimmed.startsWith('//') && !trimmed.startsWith('*');
    })
    .join('\n');
}

/** Every `env.NAME` the config reads. */
function configVariables(): string[] {
  const found = new Set<string>();
  for (const match of withoutComments(CONFIG).matchAll(/\benv\.([A-Z][A-Z0-9_]*)/g)) {
    const name = match[1];
    if (name) found.add(name);
  }
  return [...found].sort();
}

const AWS_RUNTIME_SECRETS = [
  'DATABASE_URL',
  'IP_HASH_SALT',
  'OXY_FILES_WEBHOOK_SECRET',
  'OXY_FILES_WEBHOOK_SECRET_PREVIOUS',
  'STRIPE_SECRET_KEY_TEST',
  'STRIPE_PUBLISHABLE_KEY_TEST',
  'STRIPE_WEBHOOK_SECRET_TEST',
  'STRIPE_CONNECT_WEBHOOK_SECRET_TEST',
  'STRIPE_WEBHOOK_SECRET_PREVIOUS_TEST',
  'STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS_TEST',
  'STRIPE_SECRET_KEY_LIVE',
  'STRIPE_PUBLISHABLE_KEY_LIVE',
  'STRIPE_WEBHOOK_SECRET_LIVE',
  'STRIPE_CONNECT_WEBHOOK_SECRET_LIVE',
  'STRIPE_WEBHOOK_SECRET_PREVIOUS_LIVE',
  'STRIPE_CONNECT_WEBHOOK_SECRET_PREVIOUS_LIVE',
] as const;

describe('AWS owns backend runtime credentials', () => {
  it('forbids GitHub credential copying and SSM mutation in deployment', () => {
    expect(WORKFLOW).not.toMatch(/secrets\.[A-Z_]+/);
    expect(WORKFLOW).not.toContain('sync_secret');
    expect(WORKFLOW).not.toContain('put-parameter');
  });
  it('classifies every config read without silently losing a credential', () => {
    const configured = new Set([...Object.keys(INFRA_CONFIGURATION), ...AWS_RUNTIME_SECRETS]);
    expect(configVariables().filter((name) => !configured.has(name))).toEqual([]);
    expect(configVariables().length).toBeGreaterThanOrEqual(15);
    const read = new Set(configVariables());
    for (const name of configured) expect([name, read.has(name)]).toEqual([name, true]);
    for (const reason of Object.values(INFRA_CONFIGURATION))
      expect(reason.length).toBeGreaterThan(10);
  });
});
