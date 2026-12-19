/**
 * Print the read-only duplicate session tax report (`duplicateSessionTaxReport.ts`):
 *
 *     bun run tax:duplicate-session-report
 *
 * Writes nothing. A production run is a one-shot ECS task of the release
 * image, like a migration. Needs `DATABASE_URL`.
 */
import { connectPostgres, disconnectPostgres, getDb } from '../../db/postgres';
import { duplicateSessionTaxReport } from './duplicateSessionTaxReport';

async function main(): Promise<void> {
  await connectPostgres();
  try {
    console.info(JSON.stringify(await duplicateSessionTaxReport(getDb()), null, 2));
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
