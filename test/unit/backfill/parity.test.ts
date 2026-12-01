import { describe, expect, it } from 'vitest';
import { compareDailyCounts, diffDailyCounts, type DailyCountSource } from '../../../src/application/backfill/compareDailyCounts';

const source = (counts: Record<string, number>): DailyCountSource & { calls: Array<[Date, Date]> } => ({
  calls: [],
  async dailyCounts(from: Date, toExclusive: Date) {
    this.calls.push([from, toExclusive]);
    return new Map(Object.entries(counts));
  },
});

describe('diffDailyCounts (zero tolerance)', () => {
  it('is ok when every day matches', () => {
    const r = diffDailyCounts(new Map([['2026-10-01', 4], ['2026-10-02', 2]]), new Map([['2026-10-01', 4], ['2026-10-02', 2]]));
    expect(r.ok).toBe(true);
    expect(r.mismatches).toBe(0);
    expect(r.days).toEqual([
      { day: '2026-10-01', intents: 4, analytics: 4, diff: 0 },
      { day: '2026-10-02', intents: 2, analytics: 2, diff: 0 },
    ]);
  });

  it('flags an off-by-one day, a day missing on one side (counts as 0) and orders days', () => {
    const r = diffDailyCounts(new Map([['2026-10-03', 5], ['2026-10-01', 4]]), new Map([['2026-10-01', 3], ['2026-10-02', 1]]));
    expect(r.ok).toBe(false);
    expect(r.mismatches).toBe(3);
    expect(r.days).toEqual([
      { day: '2026-10-01', intents: 4, analytics: 3, diff: -1 },
      { day: '2026-10-02', intents: 0, analytics: 1, diff: 1 },
      { day: '2026-10-03', intents: 5, analytics: 0, diff: -5 },
    ]);
  });

  it('two empty sides are ok (nothing to compare is not a mismatch)', () => {
    expect(diffDailyCounts(new Map(), new Map())).toMatchObject({ ok: true, mismatches: 0, days: [] });
  });
});

describe('compareDailyCounts', () => {
  it('queries both sides over the same whole-day UTC range and diffs them', async () => {
    const intents = source({ '2026-10-01': 4 });
    const analytics = source({ '2026-10-01': 4 });
    const from = new Date('2026-10-01T00:00:00Z');
    const to = new Date('2026-10-02T00:00:00Z');
    const r = await compareDailyCounts({ intents, analytics, from, toExclusive: to });
    expect(r.ok).toBe(true);
    expect(intents.calls).toEqual([[from, to]]);
    expect(analytics.calls).toEqual([[from, to]]);
  });

  it('reports a mismatch when the sides differ', async () => {
    const from = new Date('2026-10-01T00:00:00Z');
    const to = new Date('2026-10-02T00:00:00Z');
    const r = await compareDailyCounts({ intents: source({ '2026-10-01': 4 }), analytics: source({ '2026-10-01': 3 }), from, toExclusive: to });
    expect(r).toMatchObject({ ok: false, mismatches: 1 });
  });

  it('rejects ranges that are not whole UTC days or are reversed', async () => {
    const s = source({});
    await expect(
      compareDailyCounts({ intents: s, analytics: s, from: new Date('2026-10-01T05:00:00Z'), toExclusive: new Date('2026-10-03T00:00:00Z') }),
    ).rejects.toThrow(/whole UTC day/i);
    await expect(
      compareDailyCounts({ intents: s, analytics: s, from: new Date('2026-10-03T00:00:00Z'), toExclusive: new Date('2026-10-01T00:00:00Z') }),
    ).rejects.toThrow(/before/i);
  });
});
