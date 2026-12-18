/**
 * The one-time backfill of `customers.oxy_account_id` from oxy-api's
 * `metadata.oxy_account_id` (ADR 0027 D4), by hand:
 *
 *     bun run customers:backfill-oxy-account            # plan only (the default)
 *     bun run customers:backfill-oxy-account -- --apply # bind what the plan lists
 *
 * Read-only unless `--apply` is given. A production run is a one-shot ECS task
 * of the release image, like a migration, and needs the owner's OK after a
 * reviewed plan-only run. Needs `DATABASE_URL`.
 */
import { connectPostgres, disconnectPostgres, getDb } from '../../db/postgres';
import {
  applyOxyAccountBackfill,
  describeBackfillPlan,
  planOxyAccountBackfill,
} from './oxyAccountBackfill';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  await connectPostgres();
  try {
    const plan = await planOxyAccountBackfill(getDb());
    console.info(
      JSON.stringify({ mode: apply ? 'apply' : 'plan', plan: describeBackfillPlan(plan) }, null, 2),
    );
    if (!apply) return;
    const outcome = await applyOxyAccountBackfill(getDb(), plan);
    console.info(JSON.stringify({ bound: outcome.bound, skipped: outcome.skipped }, null, 2));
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
