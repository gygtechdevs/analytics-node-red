/**
 * Cutover parity check: daily message_events counts must match in intents and analytics (zero tolerance).
 * Read-only on both databases. Exit code 0 = identical, 1 = mismatch or error.
 *
 *     INTENTS_DATABASE_URL=... ANALYTICS_DATABASE_URL=... npm run parity:counts -- --from 2026-10-01 [--to 2026-11-22]
 *
 * Default end is yesterday (UTC): the current day is still being written. Compare whole days only.
 */
import dotenv from 'dotenv';
import { Pool } from 'pg';
import { parseCompareArgs } from '../src/application/backfill/cli';
import { compareDailyCounts } from '../src/application/backfill/compareDailyCounts';
import { PgMessageEventCounts } from '../src/infrastructure/backfill/pgAdapters';

dotenv.config();

async function main(): Promise<void> {
  const options = parseCompareArgs(process.argv.slice(2), process.env);
  const ssl = process.env.PG_SSL === 'true' ? { rejectUnauthorized: false } : undefined;
  const readOnly = '-c default_transaction_read_only=on';
  const intentsPool = new Pool({ connectionString: options.sourceUrl, ssl, options: readOnly });
  const analyticsPool = new Pool({ connectionString: options.targetUrl, ssl, options: readOnly });
  try {
    const result = await compareDailyCounts({
      intents: new PgMessageEventCounts(intentsPool),
      analytics: new PgMessageEventCounts(analyticsPool),
      from: options.from,
      toExclusive: options.toExclusive,
    });
    console.log('day         intents  analytics  diff');
    for (const d of result.days) {
      console.log(`${d.day}  ${String(d.intents).padStart(7)}  ${String(d.analytics).padStart(9)}  ${d.diff}${d.diff === 0 ? '' : '  <-- MISMATCH'}`);
    }
    console.log(result.ok ? `OK: ${result.days.length} day(s) identical.` : `FAIL: ${result.mismatches} day(s) differ (tolerance 0).`);
    if (!result.ok) process.exitCode = 1;
  } finally {
    await Promise.all([intentsPool.end(), analyticsPool.end()]);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
