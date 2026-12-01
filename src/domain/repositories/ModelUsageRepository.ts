import type { UsageGroup } from '../modelCost';

/** One Bedrock invocation as stored. No text fields exist by design (R-MOD-8). */
export interface NewModelUsageEvent {
  /** Idempotency key: the producer's eventId. */
  sourceId: string;
  occurredAt: Date;
  modelId: string;
  purpose: string;
  status: 'ok' | 'error';
  /** null = Bedrock reported none (unknown, never 0). */
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number | null;
}

/** Half-open [from, to) instants (UTC day boundaries). */
export interface UsageRange {
  from: Date;
  to: Date;
}

export interface ModelUsageRepository {
  /** Returns the number of rows actually inserted (replays and duplicates do not count). */
  insertMany(events: NewModelUsageEvent[]): Promise<number>;
  /** Usage grouped by UTC day, model and purpose. Pricing is applied by the domain, never in SQL. */
  aggregate(range: UsageRange): Promise<UsageGroup[]>;
}
