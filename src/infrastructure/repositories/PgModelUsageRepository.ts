import type { Pool } from 'pg';
import type { UsageGroup } from '../../domain/modelCost';
import type {
  ModelUsageRepository,
  NewModelUsageEvent,
  UsageRange,
} from '../../domain/repositories/ModelUsageRepository';

const COLUMNS = [
  'source_id',
  'occurred_at',
  'model_id',
  'purpose',
  'status',
  'input_tokens',
  'output_tokens',
  'latency_ms',
] as const;

interface Row {
  day: string;
  model_id: string;
  purpose: string;
  calls: number | string;
  failed_calls: number | string;
  unknown_calls: number | string;
  input_tokens: number | string;
  output_tokens: number | string;
}

/**
 * Per UTC day, model and purpose. A successful call counts toward token sums only when BOTH counts
 * are known; otherwise it is an unknown call (counted, never valued). Failed calls are separate.
 */
const AGGREGATE_SQL = `
  SELECT to_char((occurred_at AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day,
         model_id, purpose,
         (count(*) FILTER (WHERE status = 'ok'))::int AS calls,
         (count(*) FILTER (WHERE status <> 'ok'))::int AS failed_calls,
         (count(*) FILTER (WHERE status = 'ok' AND (input_tokens IS NULL OR output_tokens IS NULL)))::int AS unknown_calls,
         COALESCE(sum(input_tokens) FILTER (WHERE status = 'ok' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL), 0)::bigint AS input_tokens,
         COALESCE(sum(output_tokens) FILTER (WHERE status = 'ok' AND input_tokens IS NOT NULL AND output_tokens IS NOT NULL), 0)::bigint AS output_tokens
    FROM model_usage_events
   WHERE occurred_at >= $1 AND occurred_at < $2
   GROUP BY 1, 2, 3`;

export class PgModelUsageRepository implements ModelUsageRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async insertMany(events: NewModelUsageEvent[]): Promise<number> {
    if (events.length === 0) return 0;
    const values: unknown[] = [];
    const rows = events.map((e, row) => {
      values.push(e.sourceId, e.occurredAt, e.modelId, e.purpose, e.status, e.inputTokens, e.outputTokens, e.latencyMs);
      return `(${COLUMNS.map((_, col) => `$${row * COLUMNS.length + col + 1}`).join(', ')})`;
    });
    const result = await this.pool.query(
      `INSERT INTO model_usage_events (${COLUMNS.join(', ')}) VALUES ${rows.join(', ')}
       ON CONFLICT (source_id) DO NOTHING`,
      values,
    );
    return result.rowCount ?? 0;
  }

  async aggregate(range: UsageRange): Promise<UsageGroup[]> {
    const { rows } = await this.pool.query<Row>(AGGREGATE_SQL, [range.from, range.to]);
    return rows.map((r) => ({
      day: r.day,
      modelId: r.model_id,
      purpose: r.purpose,
      calls: Number(r.calls),
      failedCalls: Number(r.failed_calls),
      unknownCalls: Number(r.unknown_calls),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
    }));
  }
}
