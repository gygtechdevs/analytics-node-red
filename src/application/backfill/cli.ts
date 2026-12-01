import { MAX_BATCH_SIZE, assertDistinctDatabases, cutoffFromStartId } from './backfillMessageEvents';

type Env = Record<string, string | undefined>;

export interface BackfillCliOptions {
  sourceUrl: string;
  targetUrl: string;
  cutoff: Date;
  batchSize: number;
  apply: boolean;
}

export interface CompareCliOptions {
  sourceUrl: string;
  targetUrl: string;
  from: Date;
  toExclusive: Date;
}

const DEFAULT_BATCH_SIZE = 500;
const DAY_MS = 86_400_000;

/** Database URLs come ONLY from the environment so credentials never land in shell history. */
function urls(env: Env): { sourceUrl: string; targetUrl: string } {
  const sourceUrl = env.INTENTS_DATABASE_URL;
  const targetUrl = env.ANALYTICS_DATABASE_URL;
  if (!sourceUrl) throw new Error('INTENTS_DATABASE_URL is required (read-only access to the intents database)');
  if (!targetUrl) throw new Error('ANALYTICS_DATABASE_URL is required');
  assertDistinctDatabases(sourceUrl, targetUrl);
  return { sourceUrl, targetUrl };
}

function parseDay(value: string | undefined, flag: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  const date = match ? new Date(`${value}T00:00:00Z`) : new Date(Number.NaN);
  if (!match || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`${flag} must be a valid date (YYYY-MM-DD)`);
  }
  return date;
}

function flags(argv: string[], known: Record<string, boolean>): Map<string, string | true> {
  const found = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const takesValue = known[arg];
    if (takesValue === undefined) throw new Error(`Unknown option ${arg}`);
    if (takesValue) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      found.set(arg, value);
      i += 1;
    } else {
      found.set(arg, true);
    }
  }
  return found;
}

export function parseBackfillArgs(argv: string[], env: Env): BackfillCliOptions {
  const f = flags(argv, { '--apply': false, '--dry-run': false, '--batch-size': true, '--cutoff': true });
  const { sourceUrl, targetUrl } = urls(env);
  const rawBatch = f.get('--batch-size');
  const batchSize = rawBatch === undefined ? DEFAULT_BATCH_SIZE : Number(rawBatch);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new Error(`Invalid batch size: expected an integer between 1 and ${MAX_BATCH_SIZE}`);
  }
  const rawCutoff = f.get('--cutoff');
  let cutoff: Date;
  if (typeof rawCutoff === 'string') {
    cutoff = new Date(rawCutoff);
    if (Number.isNaN(cutoff.getTime())) throw new Error('--cutoff must be an ISO-8601 date (T0)');
  } else {
    cutoff = cutoffFromStartId(env.ANALYTICS_GROUP_START_ID);
  }
  // Writes need an explicit --apply; --dry-run is accepted for readability and wins if both are given.
  const apply = f.get('--apply') === true && f.get('--dry-run') !== true;
  return { sourceUrl, targetUrl, cutoff, batchSize, apply };
}

export function parseCompareArgs(argv: string[], env: Env, now: Date = new Date()): CompareCliOptions {
  const f = flags(argv, { '--from': true, '--to': true });
  const rawFrom = f.get('--from');
  if (typeof rawFrom !== 'string') throw new Error('--from YYYY-MM-DD is required');
  const { sourceUrl, targetUrl } = urls(env);
  const from = parseDay(rawFrom, '--from');
  const rawTo = f.get('--to');
  // Default end: start of today UTC (the current day is still being written on both sides).
  const toExclusive =
    typeof rawTo === 'string'
      ? new Date(parseDay(rawTo, '--to').getTime() + DAY_MS)
      : new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
  return { sourceUrl, targetUrl, from, toExclusive };
}
