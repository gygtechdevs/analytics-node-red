import { describe, expect, it, vi } from 'vitest';
import {
  assertDistinctDatabases,
  backfillMessageEvents,
  cutoffFromStartId,
  type BackfillSource,
  type BackfillTarget,
  type SourceEvent,
  type TargetEvent,
} from '../../../src/application/backfill/backfillMessageEvents';

const T0 = new Date('2026-11-01T00:00:00.000Z');
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const event = (n: number, occurredAt: string): SourceEvent => ({
  id: uuid(n),
  occurredAt: new Date(occurredAt),
  channel: 'whatsapp',
  channelName: 'WA',
  conversationId: 'a'.repeat(64),
  intent: n % 2 ? 'plazo_fijo' : null,
  matched: n % 2 === 1,
  tags: n % 2 ? ['x'] : [],
  routedStep: null,
  outcome: 'ok',
  nodeRedStatus: 200,
  durationMs: 10 + n,
});

class FakeSource implements BackfillSource {
  readonly limits: number[] = [];
  constructor(readonly rows: SourceEvent[]) {}
  async readBatch(q: { before: Date; afterId: string | null; limit: number }): Promise<SourceEvent[]> {
    this.limits.push(q.limit);
    return this.rows
      .filter((r) => r.occurredAt < q.before && (q.afterId === null || r.id > q.afterId))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .slice(0, q.limit);
  }
  async countBefore(before: Date): Promise<number> {
    return this.rows.filter((r) => r.occurredAt < before).length;
  }
}

class FakeTarget implements BackfillTarget {
  readonly rows = new Map<string, TargetEvent>();
  insertCalls = 0;
  async findExisting(sourceIds: string[]): Promise<Set<string>> {
    return new Set(sourceIds.filter((s) => this.rows.has(s)));
  }
  async insertMany(rows: TargetEvent[]): Promise<number> {
    this.insertCalls += 1;
    let inserted = 0;
    for (const r of rows) {
      if (!this.rows.has(r.sourceId)) {
        this.rows.set(r.sourceId, r); // ON CONFLICT DO NOTHING
        inserted += 1;
      }
    }
    return inserted;
  }
  async countBackfilled(): Promise<number> {
    return [...this.rows.keys()].filter((k) => k.startsWith('intents:')).length;
  }
}

const history = (): SourceEvent[] => [
  event(1, '2026-10-01T10:00:00Z'),
  event(2, '2026-10-05T10:00:00Z'),
  event(3, '2026-10-31T23:59:59.999Z'),
  event(4, '2026-10-10T10:00:00Z'),
  event(5, '2026-10-12T10:00:00Z'),
  event(6, '2026-11-01T00:00:00.000Z'), // exactly T0: belongs to the stream, NOT the backfill
  event(7, '2026-11-03T10:00:00Z'), // after T0
];

describe('backfillMessageEvents (S-ING-9)', () => {
  it('running twice leaves the target with exactly the source count (idempotent)', async () => {
    const source = new FakeSource(history());
    const target = new FakeTarget();
    const first = await backfillMessageEvents({ source, target, cutoff: T0, batchSize: 2, apply: true });
    expect(first).toMatchObject({ mode: 'apply', sourceCount: 5, scanned: 5, inserted: 5, alreadyPresent: 0, batches: 3 });
    const second = await backfillMessageEvents({ source, target, cutoff: T0, batchSize: 2, apply: true });
    expect(second).toMatchObject({ inserted: 0, alreadyPresent: 5, scanned: 5 });
    expect(target.rows.size).toBe(await source.countBefore(T0));
    expect(second.targetBackfilledCount).toBe(5);
  });

  it('copies only rows strictly before T0 and keys them intents:<uuid>', async () => {
    const target = new FakeTarget();
    await backfillMessageEvents({ source: new FakeSource(history()), target, cutoff: T0, batchSize: 100, apply: true });
    expect([...target.rows.keys()].sort()).toEqual([1, 2, 3, 4, 5].map((n) => `intents:${uuid(n)}`));
  });

  it('copies exactly the analytics columns: no content, no phone data, nothing extra', async () => {
    const target = new FakeTarget();
    const dirty = { ...event(1, '2026-10-01T10:00:00Z'), text: 'hola', phone: '5491155550000' } as SourceEvent;
    await backfillMessageEvents({ source: new FakeSource([dirty]), target, cutoff: T0, batchSize: 10, apply: true });
    expect(Object.keys([...target.rows.values()][0] as object).sort()).toEqual(
      [
        'channel', 'channelName', 'conversationId', 'durationMs', 'intent', 'matched', 'nodeRedStatus',
        'occurredAt', 'outcome', 'routedStep', 'sourceId', 'tags',
      ].sort(),
    );
  });

  it('is a dry run when apply=false: writes nothing and reports wouldInsert', async () => {
    const target = new FakeTarget();
    const result = await backfillMessageEvents({ source: new FakeSource(history()), target, cutoff: T0, batchSize: 3, apply: false });
    expect(target.insertCalls).toBe(0);
    expect(target.rows.size).toBe(0);
    expect(result).toMatchObject({ mode: 'dry-run', sourceCount: 5, scanned: 5, wouldInsert: 5, inserted: 0, alreadyPresent: 0 });
  });

  it('a dry run after an apply reports nothing left to insert', async () => {
    const source = new FakeSource(history());
    const target = new FakeTarget();
    await backfillMessageEvents({ source, target, cutoff: T0, batchSize: 3, apply: true });
    const dry = await backfillMessageEvents({ source, target, cutoff: T0, batchSize: 3, apply: false });
    expect(dry).toMatchObject({ wouldInsert: 0, alreadyPresent: 5 });
  });

  it('resumes after a partial earlier run and only inserts the missing rows', async () => {
    const source = new FakeSource(history());
    const target = new FakeTarget();
    await target.insertMany([{ ...event(2, '2026-10-05T10:00:00Z'), sourceId: `intents:${uuid(2)}` }]);
    const r = await backfillMessageEvents({ source, target, cutoff: T0, batchSize: 10, apply: true });
    expect(r).toMatchObject({ inserted: 4, alreadyPresent: 1 });
  });

  it('honours the batch size on every read', async () => {
    const source = new FakeSource(history());
    await backfillMessageEvents({ source, target: new FakeTarget(), cutoff: T0, batchSize: 2, apply: true });
    expect(new Set(source.limits)).toEqual(new Set([2]));
  });

  it('reports progress through the logger without row data', async () => {
    const log = vi.fn();
    await backfillMessageEvents({ source: new FakeSource(history()), target: new FakeTarget(), cutoff: T0, batchSize: 5, apply: false, log });
    expect(log).toHaveBeenCalled();
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('aaaaaaaa');
  });

  it.each([0, -1, 1.5, Number.NaN, 5001])('rejects an invalid batch size (%s)', async (batchSize) => {
    await expect(
      backfillMessageEvents({ source: new FakeSource([]), target: new FakeTarget(), cutoff: T0, batchSize, apply: false }),
    ).rejects.toThrow(/batch size/i);
  });

  it('rejects an invalid cutoff', async () => {
    await expect(
      backfillMessageEvents({ source: new FakeSource([]), target: new FakeTarget(), cutoff: new Date('nope'), batchSize: 10, apply: false }),
    ).rejects.toThrow(/cutoff/i);
  });
});

describe('cutoffFromStartId (T0 = ANALYTICS_GROUP_START_ID time)', () => {
  it('reads the millisecond time out of a stream id, with or without sequence', () => {
    expect(cutoffFromStartId('1793491200000-0')).toEqual(new Date(1793491200000));
    expect(cutoffFromStartId('1793491200000')).toEqual(new Date(1793491200000));
  });
  it.each(['0', '0-0', '$', '', undefined, 'abc', '-5'])('refuses %s: there is no T0 to split on', (value) => {
    expect(() => cutoffFromStartId(value)).toThrow(/ANALYTICS_GROUP_START_ID|T0|cutoff/i);
  });
});

describe('assertDistinctDatabases', () => {
  it('refuses the very same URL', () => {
    expect(() => assertDistinctDatabases('postgres://u:p@h:5432/db', 'postgres://u:p@h:5432/db')).toThrow(/same/i);
  });
  it('refuses the same host, port and database even with other credentials or params', () => {
    expect(() => assertDistinctDatabases('postgres://a:b@h/db', 'postgres://c:d@h:5432/db?sslmode=require')).toThrow(/same/i);
  });
  it('accepts a different database on the same server and different hosts', () => {
    expect(() => assertDistinctDatabases('postgres://a:b@h/platform_db', 'postgres://c:d@h/node_red_analytics')).not.toThrow();
    expect(() => assertDistinctDatabases('postgres://a:b@h1/db', 'postgres://a:b@h2/db')).not.toThrow();
  });
  it('never echoes credentials in its error', () => {
    expect(() => assertDistinctDatabases('postgres://u:sekret@h/db', 'postgres://u:sekret@h/db')).toThrow(/same/i);
    try {
      assertDistinctDatabases('postgres://u:sekret@h/db', 'postgres://u:sekret@h/db');
    } catch (error) {
      expect(String(error)).not.toContain('sekret');
    }
  });
  it('rejects unparsable URLs', () => {
    expect(() => assertDistinctDatabases('not a url', 'postgres://h/db')).toThrow(/invalid/i);
  });
});
