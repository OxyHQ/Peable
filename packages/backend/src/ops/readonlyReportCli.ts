/**
 * `bun packages/backend/src/ops/readonlyReportCli.ts <report>` — what the
 * read-only report workflow runs in a one-shot ECS task. Refuses a name that
 * is not in `READONLY_REPORTS` BEFORE connecting; prints exactly one line,
 * `PEABLE_READONLY_REPORT=<json>`, the only output the workflow shows.
 */
import { connectPostgres, disconnectPostgres, getDb } from '../db/postgres';
import { isReadonlyReportName, READONLY_REPORT_MARKER, runReadonlyReport } from './readonlyReports';

async function main(): Promise<void> {
  const name = process.argv[2] ?? '';
  if (!isReadonlyReportName(name)) {
    console.error(`unknown read-only report: ${JSON.stringify(name)}`);
    process.exitCode = 2;
    return;
  }
  await connectPostgres();
  try {
    console.info(`${READONLY_REPORT_MARKER}${await runReadonlyReport(getDb(), name)}`);
  } finally {
    await disconnectPostgres();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
