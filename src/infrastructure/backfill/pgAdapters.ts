import type {
  BackfillSource,
  BackfillTarget,
  SourceEvent,
  TargetEvent,
} from '../../application/backfill/backfillMessageEvents';
import type { DailyCountSource } from '../../application/backfill/compareDailyCounts';

/** The slice of pg.Pool these adapters use, so tests inject a fake and never touch a database. */
export interface Queryable {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount?: number | null }>;
}

interface SourceRow {
  id: string;
  occurred_at: Date;
  channel: string;
  channel_name: string | null;
  conversation_id: string;
  intent: string | null;
  matched: boolean;
  tags: string[] | null;
  routed_step: string | null;
  outcome: 'ok' | 'no_intent' | 'error';
  node_red_status: number | null;
  duration_ms: number | null;
}

/** READ-ONLY against the intents database: SELECT statements only. */
export class PgIntentsSource implements BackfillSource {
  constructor(private readonly db: Queryable) {}

  async readBatch(query: { before: Date; afterId: string | null; limit: number }): Promise<SourceEvent[]> {
    const { rows } = await this.db.query<SourceRow>(
      `SELECT id::text AS id, occurred_at, channel, channel_name, conversation_id, intent, matched, tags,
              routed_step, outcome, node_red_status, duration_ms
         FROM message_events
        WHERE occurred_at < $1 AND ($2::uuid IS NULL OR id > $2::uuid)
        ORDER BY id
        LIMIT $3`,
      [query.before, query.afterId, query.limit],
    );
    return rows.map((r) => ({
      id: r.id,
      occurredAt: r.occurred_at,
      channel: r.channel,
      channelName: r.channel_name,
      conversationId: r.conversation_id,
      intent: r.intent,
      matched: r.matched,
      tags: r.tags ?? [],
      routedStep: r.routed_step,
      outcome: r.outcome,
      nodeRedStatus: r.node_red_status,
      durationMs: r.duration_ms,
    }));
  }

  async countBefore(before: Date): Promise<number> {
    const { rows } = await this.db.query<{ n: string | number }>(
      'SELECT count(*) AS n FROM message_events WHERE occurred_at < $1',
      [before],
    );
    return Number(rows[0]?.n ?? 0);
  }
}

const COLUMNS = 12;

export class PgAnalyticsTarget implements BackfillTarget {
  constructor(private readonly db: Queryable) {}

  async findExisting(sourceIds: string[]): Promise<Set<string>> {
    if (sourceIds.length === 0) return new Set();
    const { rows } = await this.db.query<{ source_id: string }>(
      'SELECT source_id FROM message_events WHERE source_id = ANY($1::text[])',
      [sourceIds],
    );
    return new Set(rows.map((r) => r.source_id));
  }

  async insertMany(rows: TargetEvent[]): Promise<number> {
    if (rows.length === 0) return 0;
    const values: unknown[] = [];
    const tuples = rows.map((r, i) => {
      values.push(
        r.sourceId, r.occurredAt, r.channel, r.channelName, r.conversationId, r.intent,
        r.matched, r.tags, r.routedStep, r.outcome, r.nodeRedStatus, r.durationMs,
      );
      const base = i * COLUMNS;
      return `(${Array.from({ length: COLUMNS }, (_, k) => `$${base + k + 1}`).join(', ')})`;
    });
    const result = await this.db.query(
      `INSERT INTO message_events
         (source_id, occurred_at, channel, channel_name, conversation_id, intent, matched, tags,
          routed_step, outcome, node_red_status, duration_ms)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (source_id) DO NOTHING`,
      values,
    );
    return result.rowCount ?? 0;
  }

  async countBackfilled(): Promise<number> {
    const { rows } = await this.db.query<{ n: string | number }>(
      "SELECT count(*) AS n FROM message_events WHERE source_id LIKE 'intents:%'",
    );
    return Number(rows[0]?.n ?? 0);
  }
}

/** Same query on both databases (intents and analytics share the message_events shape). */
export class PgMessageEventCounts implements DailyCountSource {
  constructor(private readonly db: Queryable) {}

  async dailyCounts(from: Date, toExclusive: Date): Promise<Map<string, number>> {
    const { rows } = await this.db.query<{ day: string; n: string | number }>(
      `SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS n
         FROM message_events
        WHERE occurred_at >= $1 AND occurred_at < $2
        GROUP BY 1
        ORDER BY 1`,
      [from, toExclusive],
    );
    return new Map(rows.map((r) => [r.day, Number(r.n)]));
  }
}
