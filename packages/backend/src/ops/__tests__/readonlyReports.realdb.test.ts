/**
 * The read-only report runner (owner, 2026-12-19): the allowlist in code is
 * the one the workflow offers, an unknown name is refused, and the database
 * itself refuses a write inside the report's transaction.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';

const { READONLY_REPORTS, inReadOnlyTransaction, isReadonlyReportName, runReadonlyReport } =
  await import('../readonlyReports');
const { gatewayDb, useGatewayDatabase } = await import(
  '../../__tests__/helpers/gatewayTestDatabase'
);
const { POSTGRES_TESTS_ENABLED } = await import('../../db/testDatabase');

const WORKFLOW = join(import.meta.dir, '../../../../../.github/workflows/readonly-report.yml');

test("the workflow's options are exactly the allowlist", () => {
  const text = readFileSync(WORKFLOW, 'utf8');
  const options = text.slice(text.indexOf('options:')).split('\n').slice(1);
  const offered: string[] = [];
  for (const line of options) {
    const match = /^\s+- '([^']+)'\s*$/.exec(line);
    if (!match) break;
    offered.push(match[1] as string);
  }
  expect(offered.sort()).toEqual(Object.keys(READONLY_REPORTS).sort());
});

test('a name outside the allowlist is not a report', () => {
  expect(isReadonlyReportName('tax:duplicate-session-report')).toBe(true);
  expect(isReadonlyReportName('drop:everything')).toBe(false);
  expect(isReadonlyReportName('toString')).toBe(false);
});

describe.skipIf(!POSTGRES_TESTS_ENABLED)('read-only, by the database', () => {
  useGatewayDatabase();

  test('a write inside the report transaction is refused by Postgres', async () => {
    let refused: unknown;
    try {
      await inReadOnlyTransaction(gatewayDb(), (tx) =>
        tx.execute(sql`create table readonly_probe (id int)`),
      );
    } catch (error) {
      refused = error;
    }
    // Postgres' own refusal (25006 read_only_sql_transaction), wherever the
    // driver puts it in the error chain.
    const chain: unknown[] = [];
    for (let e: unknown = refused; e; e = (e as { cause?: unknown }).cause) chain.push(e);
    expect(chain.some((e) => (e as { code?: unknown }).code === '25006')).toBe(true);
  });

  test('every allowlisted report runs and answers JSON', async () => {
    for (const name of Object.keys(READONLY_REPORTS)) {
      if (!isReadonlyReportName(name)) throw new Error(name);
      const answer = JSON.parse(await runReadonlyReport(gatewayDb(), name));
      expect(answer.report).toBe(name);
      expect(Array.isArray(answer.answer)).toBe(true);
    }
  });
});
