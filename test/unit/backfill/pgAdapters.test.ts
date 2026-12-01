import { describe, expect, it } from 'vitest';
import { PgAnalyticsTarget, PgIntentsSource, PgMessageEventCounts, type Queryable } from '../../../src/infrastructure/backfill/pgAdapters';

const recorder = (rows: unknown[] = [], rowCount: number | null = rows.length) => {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const db: Queryable = {
    async query(text: string, values: unknown[] = []) {
      calls.push({ text, values });
      return { rows: rows as never[], rowCount };
    },
  };
  return { db, calls };
};

describe('PgIntentsSource (read-only against intents)', () => {
  it('reads keyset-paginated rows strictly before T0 with only SELECT statements', async () => {
    const { db, calls } = recorder([
      {
        id: 'u1', occurred_at: new Date('2026-10-01T00:00:00Z'), channel: 'web', channel_name: null, conversation_id: 'h', intent: null,
        matched: false, tags: [], routed_step: null, outcome: 'ok', node_red_status: null, duration_ms: null,
      },
    ]);
    const before = new Date('2026-11-01T00:00:00Z');
    const rows = await new PgIntentsSource(db).readBatch({ before, afterId: 'u0', limit: 50 });
    expect(rows).toEqual([
      {
        id: 'u1', occurredAt: new Date('2026-10-01T00:00:00Z'), channel: 'web', channelName: null, conversationId: 'h', intent: null,
        matched: false, tags: [], routedStep: null, outcome: 'ok', nodeRedStatus: null, durationMs: null,
      },
    ]);
    const { text, values } = calls[0] as { text: string; values: unknown[] };
    expect(text).toMatch(/^\s*SELECT/i);
    expect(text).toMatch(/FROM message_events/);
    expect(text).toMatch(/occurred_at < \$1/);
    expect(text).toMatch(/ORDER BY id/);
    expect(text).toMatch(/LIMIT \$3/);
    expect(text).not.toMatch(/INSERT|UPDATE|DELETE|DROP|TRUNCATE/i);
    expect(values).toEqual([before, 'u0', 50]);
  });

  it('first page passes a null cursor', async () => {
    const { db, calls } = recorder([]);
    await new PgIntentsSource(db).readBatch({ before: new Date(0), afterId: null, limit: 1 });
    expect((calls[0] as { values: unknown[] }).values[1]).toBeNull();
  });

  it('counts rows before T0 with a SELECT', async () => {
    const { db, calls } = recorder([{ n: '7' }]);
    expect(await new PgIntentsSource(db).countBefore(new Date('2026-11-01T00:00:00Z'))).toBe(7);
    expect((calls[0] as { text: string }).text).toMatch(/^\s*SELECT count\(\*\)/i);
  });
});

describe('PgAnalyticsTarget (idempotent writes)', () => {
  const row = {
    sourceId: 'intents:u1', occurredAt: new Date('2026-10-01T00:00:00Z'), channel: 'web', channelName: null, conversationId: 'h',
    intent: 'x', matched: true, tags: ['t'], routedStep: null, outcome: 'ok' as const, nodeRedStatus: 200, durationMs: 5,
  };

  it('inserts with ON CONFLICT (source_id) DO NOTHING and returns the real inserted count', async () => {
    const { db, calls } = recorder([], 1);
    const inserted = await new PgAnalyticsTarget(db).insertMany([row, { ...row, sourceId: 'intents:u2' }]);
    expect(inserted).toBe(1);
    const { text, values } = calls[0] as { text: string; values: unknown[] };
    expect(text).toMatch(/INSERT INTO message_events/);
    expect(text).toMatch(/ON CONFLICT \(source_id\) DO NOTHING/);
    expect(text).not.toMatch(/phone|recipient|\btext\b/i);
    expect(values).toContain('intents:u1');
    expect(values).toContain('intents:u2');
    expect(values.length).toBe(24);
  });

  it('does not query for an empty batch', async () => {
    const { db, calls } = recorder();
    expect(await new PgAnalyticsTarget(db).insertMany([])).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('finds existing source ids with a read-only query', async () => {
    const { db, calls } = recorder([{ source_id: 'intents:u1' }]);
    expect(await new PgAnalyticsTarget(db).findExisting(['intents:u1', 'intents:u2'])).toEqual(new Set(['intents:u1']));
    expect((calls[0] as { text: string }).text).toMatch(/^\s*SELECT/i);
  });

  it('counts only backfilled rows (source_id prefix intents:)', async () => {
    const { db, calls } = recorder([{ n: '3' }]);
    expect(await new PgAnalyticsTarget(db).countBackfilled()).toBe(3);
    expect((calls[0] as { text: string }).text).toMatch(/source_id LIKE 'intents:%'/);
  });
});

describe('PgMessageEventCounts', () => {
  it('groups by UTC day over [from, to) and returns a Map', async () => {
    const { db, calls } = recorder([{ day: '2026-10-01', n: '4' }, { day: '2026-10-02', n: 2 }]);
    const from = new Date('2026-10-01T00:00:00Z');
    const to = new Date('2026-10-03T00:00:00Z');
    const counts = await new PgMessageEventCounts(db).dailyCounts(from, to);
    expect(counts).toEqual(new Map([['2026-10-01', 4], ['2026-10-02', 2]]));
    const { text, values } = calls[0] as { text: string; values: unknown[] };
    expect(text).toMatch(/^\s*SELECT/i);
    expect(text).toMatch(/AT TIME ZONE 'UTC'/);
    expect(text).toMatch(/occurred_at >= \$1 AND occurred_at < \$2/);
    expect(values).toEqual([from, to]);
  });
});
