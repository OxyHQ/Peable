/**
 * Every write catalog review covers (ADR 0027 D11) is reached only through
 * `services/catalog/catalogReview.ts`, which decides whether it applies now,
 * is a proposal a second person approves, or is refused.
 *
 * The writers themselves run in the caller's transaction and judge nothing,
 * so a route (or a job) that called one directly would change a reviewed
 * merchant's prices with one person — silently, because the write works. This
 * reads every source file and fails on such a call outside the review and the
 * writer's own module, and on anything but the review naming the
 * `catalogReviewRequired` patch field that turns review off.
 */
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const SRC = join(import.meta.dir, '..', '..', '..');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** The code, without its comments: a doc may NAME a call without making it. */
function code(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

const FILES = sources(SRC).map((path) => ({ file: relative(SRC, path), text: code(path) }));
const REVIEW = 'services/catalog/catalogReview.ts';

const WRITERS: readonly (readonly [string, string])[] = [
  ['createPriceIn', 'services/catalog/catalogService.ts'],
  ['updatePriceIn', 'services/catalog/catalogService.ts'],
  ['updateProductIn', 'services/catalog/catalogService.ts'],
  ['attachProductFeatureIn', 'services/billingEngine/entitlements.ts'],
  ['detachProductFeatureIn', 'services/billingEngine/entitlements.ts'],
  ['updateFeatureFieldsIn', 'services/billingEngine/entitlements.ts'],
  ['changeBillingSettingsIn', 'services/billingEngine/settingsAndMeters.ts'],
];

test.each(WRITERS)('%s is called only by the catalog review', (writer, home) => {
  const where = FILES.filter(({ text }) => new RegExp(`\\b${writer}\\b`).test(text))
    .map(({ file }) => file)
    .sort();
  // Vacuity floor: the writer exists and the review uses it.
  expect(where).toEqual([REVIEW, home].sort());
});

test('only the catalog review names the patch field that turns review off', () => {
  const where = FILES.filter(({ text }) => /\bcatalogReviewRequired\s*:/.test(text))
    .map(({ file }) => file)
    .sort();
  expect(where).toEqual(
    [REVIEW, 'db/billingEngine/settingsRepository.ts', 'db/schema/billingEngine.ts'].sort(),
  );
});
