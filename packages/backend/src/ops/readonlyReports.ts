/**
 * Read-only production reports (owner, 2026-12-19): the ONE allowlist of what
 * `.github/workflows/readonly-report.yml` may run against the live database,
 * as a one-shot ECS task of the live image, without anyone reading production
 * from a laptop.
 *
 * Each entry is reviewed code that returns AGGREGATES only (counts, sums,
 * months): never a customer, an Oxy account, an email or any other row a
 * person could be recognized from. Every report runs inside a READ ONLY
 * transaction, so Postgres itself refuses a write whatever the code does.
 * Adding a report is a pull request that adds it here and to the workflow's
 * `options` (a test keeps the two lists equal).
 */
import { sql } from 'drizzle-orm';
import type { Database, Transaction } from '../db/postgres';
import { duplicateSessionTaxReport } from '../services/tax/duplicateSessionTaxReport';

type Report = (tx: Transaction) => Promise<unknown>;

export const READONLY_REPORTS = {
  /** Tax transactions a subscription session recorded beside its first invoice's (fixed 2026-12-19). */
  'tax:duplicate-session-report': (tx) => duplicateSessionTaxReport(tx),
} as const satisfies Record<string, Report>;

export type ReadonlyReportName = keyof typeof READONLY_REPORTS;

export function isReadonlyReportName(name: string): name is ReadonlyReportName {
  return Object.hasOwn(READONLY_REPORTS, name);
}

/** The one line the workflow prints from the task's log: nothing else leaves it. */
export const READONLY_REPORT_MARKER = 'PEABLE_READONLY_REPORT=';

/** `work` in a READ ONLY transaction: Postgres refuses any write in it. */
export async function inReadOnlyTransaction<T>(
  db: Database,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`set transaction read only`);
    return work(tx);
  });
}

/** Run one allowlisted report in a READ ONLY transaction; its answer as JSON. */
export async function runReadonlyReport(db: Database, name: ReadonlyReportName): Promise<string> {
  const report: Report = READONLY_REPORTS[name];
  return JSON.stringify({ report: name, answer: await inReadOnlyTransaction(db, report) });
}
