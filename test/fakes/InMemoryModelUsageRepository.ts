import type {
  ModelUsageRepository,
  NewModelUsageEvent,
  UsageRange,
} from '../../src/domain/repositories/ModelUsageRepository';
import type { UsageGroup } from '../../src/domain/modelCost';

const day = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * In-memory usage store with the same UNIQUE(source_id) + DO NOTHING semantics as Postgres. The
 * aggregate mirrors the SQL of PgModelUsageRepository (UTC day, ok/error/unknown-token split).
 */
export class InMemoryModelUsageRepository implements ModelUsageRepository {
  readonly rows = new Map<string, NewModelUsageEvent>();
  /** When set, insertMany rejects (simulates the database being down). */
  failWith: Error | null = null;

  async insertMany(events: NewModelUsageEvent[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const event of events) {
      if (this.rows.has(event.sourceId)) continue;
      this.rows.set(event.sourceId, event);
      inserted += 1;
    }
    return inserted;
  }

  async aggregate(range: UsageRange): Promise<UsageGroup[]> {
    const groups = new Map<string, UsageGroup>();
    for (const e of this.rows.values()) {
      if (e.occurredAt < range.from || e.occurredAt >= range.to) continue;
      const key = `${day(e.occurredAt)}\u0000${e.modelId}\u0000${e.purpose}`;
      const g =
        groups.get(key) ??
        ({ day: day(e.occurredAt), modelId: e.modelId, purpose: e.purpose, calls: 0, failedCalls: 0, unknownCalls: 0, inputTokens: 0, outputTokens: 0 } satisfies UsageGroup);
      if (e.status === 'error') {
        g.failedCalls += 1;
      } else {
        g.calls += 1;
        if (e.inputTokens === null || e.outputTokens === null) {
          g.unknownCalls += 1;
        } else {
          g.inputTokens += e.inputTokens;
          g.outputTokens += e.outputTokens;
        }
      }
      groups.set(key, g);
    }
    return [...groups.values()];
  }
}
