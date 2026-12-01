/**
 * One-off backfill: copies historical intents `message_events` (occurred_at < T0) into the analytics DB.
 *
 *     INTENTS_DATABASE_URL=... ANALYTICS_DATABASE_URL=... ANALYTICS_GROUP_START_ID=<T0 stream id> \
 *       npm run backfill:intents                 # DRY RUN (default): reads only, prints counts
 *     ... npm run backfill:intents -- --apply    # writes (idempotent: safe to re-run)
 *
 * Options: --batch-size N (default 500, max 5000), --cutoff <ISO date> (instead of ANALYTICS_GROUP_START_ID).
 * The intents database is opened READ-ONLY. See docs in node-red-infra-cdk/docs/runbooks/analytics-service-rollout.md.
 */
import dotenv from 'dotenv';
import { Pool } from 'pg';
import { backfillMessageEvents } from '../src/application/backfill/backfillMessageEvents';
import { parseBackfillArgs } from '../src/application/backfill/cli';
import { PgAnalyticsTarget, PgIntentsSource } from '../src/infrastructure/backfill/pgAdapters';

dotenv.config();

async function main(): Promise<void> {
  const options = parseBackfillArgs(process.argv.slice(2), process.env);
  const ssl = process.env.PG_SSL === 'true' ? { rejectUnauthorized: false } : undefined;
  // Read-only session on the source: even a bug in this tool cannot write to intents.
  const sourcePool = new Pool({ connectionString: options.sourceUrl, ssl, options: '-c default_transaction_read_only=on' });
  const targetPool = new Pool({ connectionString: options.targetUrl, ssl });
  try {
    const result = await backfillMessageEvents({
      source: new PgIntentsSource(sourcePool),
      target: new PgAnalyticsTarget(targetPool),
      cutoff: options.cutoff,
      batchSize: options.batchSize,
      apply: options.apply,
      log: (line) => console.log(line),
    });
    if (!options.apply) console.log('Dry run only: nothing was written. Re-run with --apply to copy.');
    console.log(JSON.stringify(result, null, 2));
  } finally {
    await Promise.all([sourcePool.end(), targetPool.end()]);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
