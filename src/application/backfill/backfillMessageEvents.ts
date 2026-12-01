/**
 * One-off, idempotent backfill of historical intents `message_events` into the analytics DB
 * (R-ING-8, S-ING-9). Pure orchestration over two ports so it is unit-tested with in-memory fakes.
 *
 * Safety properties (by design, not by convention):
 * - dry run unless `apply` is true: a dry run only reads (source and target) and never writes;
 * - only rows with occurred_at STRICTLY BEFORE T0 are copied: rows at/after T0 arrive through the
 *   stream (the analytics group starts at T0), so copying them would double count;
 * - the idempotency key is `intents:<uuid>` with ON CONFLICT DO NOTHING in the adapter, so a re-run
 *   (or a resume after a crash) inserts nothing twice;
 * - only the analytics columns travel: no message text and no phone data exist in the source table.
 */
export interface SourceEvent {
  /** uuid primary key of the intents row. */
  id: string;
  occurredAt: Date;
  channel: string;
  channelName: string | null;
  conversationId: string;
  intent: string | null;
  matched: boolean;
  tags: string[];
  routedStep: string | null;
  outcome: 'ok' | 'no_intent' | 'error';
  nodeRedStatus: number | null;
  durationMs: number | null;
}

export interface TargetEvent extends Omit<SourceEvent, 'id'> {
  /** `intents:<uuid>` */
  sourceId: string;
}

export interface BackfillSource {
  /** Rows with occurred_at < before and id > afterId (null = from the start), ordered by id. */
  readBatch(query: { before: Date; afterId: string | null; limit: number }): Promise<SourceEvent[]>;
  countBefore(before: Date): Promise<number>;
}

export interface BackfillTarget {
  findExisting(sourceIds: string[]): Promise<Set<string>>;
  /** Inserts with ON CONFLICT (source_id) DO NOTHING; resolves with the number really inserted. */
  insertMany(rows: TargetEvent[]): Promise<number>;
  /** Rows whose source_id starts with `intents:`. */
  countBackfilled(): Promise<number>;
}

export interface BackfillOptions {
  source: BackfillSource;
  target: BackfillTarget;
  /** T0: only occurred_at < cutoff is copied. */
  cutoff: Date;
  batchSize: number;
  /** false (default everywhere) = dry run. */
  apply: boolean;
  /** Progress lines: counts only, never row data. */
  log?: (line: string) => void;
}

export interface BackfillResult {
  mode: 'dry-run' | 'apply';
  cutoff: string;
  batchSize: number;
  batches: number;
  sourceCount: number;
  scanned: number;
  alreadyPresent: number;
  inserted: number;
  wouldInsert: number;
  targetBackfilledCount: number;
}

export const MAX_BATCH_SIZE = 5000;
export const SOURCE_ID_PREFIX = 'intents:';

export function toTargetEvent(event: SourceEvent): TargetEvent {
  // Explicit field list on purpose: anything else on the source row is never copied.
  return {
    sourceId: `${SOURCE_ID_PREFIX}${event.id}`,
    occurredAt: event.occurredAt,
    channel: event.channel,
    channelName: event.channelName,
    conversationId: event.conversationId,
    intent: event.intent,
    matched: event.matched,
    tags: event.tags,
    routedStep: event.routedStep,
    outcome: event.outcome,
    nodeRedStatus: event.nodeRedStatus,
    durationMs: event.durationMs,
  };
}

export async function backfillMessageEvents(options: BackfillOptions): Promise<BackfillResult> {
  const { source, target, cutoff, batchSize, apply } = options;
  const log = options.log ?? (() => undefined);
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
    throw new Error(`Invalid batch size ${String(batchSize)}: expected an integer between 1 and ${MAX_BATCH_SIZE}`);
  }
  if (!(cutoff instanceof Date) || Number.isNaN(cutoff.getTime())) {
    throw new Error('Invalid cutoff (T0): expected a valid date');
  }

  const sourceCount = await source.countBefore(cutoff);
  log(`${apply ? 'APPLY' : 'DRY-RUN'} cutoff(T0)=${cutoff.toISOString()} batchSize=${batchSize} sourceRows=${sourceCount}`);

  let afterId: string | null = null;
  let batches = 0;
  let scanned = 0;
  let alreadyPresent = 0;
  let inserted = 0;
  let wouldInsert = 0;

  for (;;) {
    const batch: SourceEvent[] = await source.readBatch({ before: cutoff, afterId, limit: batchSize });
    if (batch.length === 0) break;
    batches += 1;
    scanned += batch.length;
    afterId = (batch[batch.length - 1] as SourceEvent).id;

    const rows = batch.map(toTargetEvent);
    const existing = await target.findExisting(rows.map((r) => r.sourceId));
    const missing = rows.filter((r) => !existing.has(r.sourceId));
    alreadyPresent += rows.length - missing.length;
    if (apply) {
      inserted += await target.insertMany(missing);
    } else {
      wouldInsert += missing.length;
    }
    log(`batch ${batches}: scanned=${scanned} alreadyPresent=${alreadyPresent} ${apply ? `inserted=${inserted}` : `wouldInsert=${wouldInsert}`}`);
    if (batch.length < batchSize) break;
  }

  const targetBackfilledCount = await target.countBackfilled();
  const result: BackfillResult = {
    mode: apply ? 'apply' : 'dry-run',
    cutoff: cutoff.toISOString(),
    batchSize,
    batches,
    sourceCount,
    scanned,
    alreadyPresent,
    inserted,
    wouldInsert,
    targetBackfilledCount,
  };
  log(`done: ${JSON.stringify(result)}`);
  return result;
}

/** T0 is the time of ANALYTICS_GROUP_START_ID (`<ms>` or `<ms>-<seq>`). `0` / `$` have no time. */
export function cutoffFromStartId(startId: string | undefined): Date {
  const match = /^(\d+)(?:-\d+)?$/.exec((startId ?? '').trim());
  const ms = match ? Number(match[1]) : 0;
  if (!match || !Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(
      'ANALYTICS_GROUP_START_ID must be a stream id carrying T0 (e.g. 1793491200000-0): refusing to guess a cutoff. Pass --cutoff <ISO date> instead.',
    );
  }
  return new Date(ms);
}

const dbIdentity = (url: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('Invalid database URL (not echoed: it may contain credentials)');
  }
  return `${parsed.hostname.toLowerCase()}:${parsed.port || '5432'}${parsed.pathname}`;
};

/** Refuses to run when both URLs point at the same host, port and database. Never echoes URLs. */
export function assertDistinctDatabases(sourceUrl: string, targetUrl: string): void {
  if (sourceUrl === targetUrl || dbIdentity(sourceUrl) === dbIdentity(targetUrl)) {
    throw new Error('Source and target are the same database: refusing to run');
  }
}
