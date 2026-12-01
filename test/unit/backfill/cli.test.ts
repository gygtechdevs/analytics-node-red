import { describe, expect, it } from 'vitest';
import { parseBackfillArgs, parseCompareArgs } from '../../../src/application/backfill/cli';

const ENV = {
  INTENTS_DATABASE_URL: 'postgres://r:p@intents-host/platform_db',
  ANALYTICS_DATABASE_URL: 'postgres://a:p@analytics-host/node_red_analytics',
  ANALYTICS_GROUP_START_ID: '1793491200000-0',
};

describe('parseBackfillArgs: safe by default', () => {
  it('defaults to a dry run, batch size 500 and T0 from ANALYTICS_GROUP_START_ID', () => {
    const o = parseBackfillArgs([], ENV);
    expect(o).toMatchObject({ apply: false, batchSize: 500, cutoff: new Date(1793491200000) });
    expect(o.sourceUrl).toBe(ENV.INTENTS_DATABASE_URL);
    expect(o.targetUrl).toBe(ENV.ANALYTICS_DATABASE_URL);
  });

  it('writes only with an explicit --apply', () => {
    expect(parseBackfillArgs(['--apply'], ENV).apply).toBe(true);
    expect(parseBackfillArgs(['--dry-run'], ENV).apply).toBe(false);
  });

  it('accepts --batch-size and --cutoff (ISO) overrides', () => {
    const o = parseBackfillArgs(['--batch-size', '100', '--cutoff', '2026-11-01T00:00:00Z'], { ...ENV, ANALYTICS_GROUP_START_ID: '0' });
    expect(o.batchSize).toBe(100);
    expect(o.cutoff).toEqual(new Date('2026-11-01T00:00:00Z'));
  });

  it('refuses to run without a T0 (start id 0 and no --cutoff)', () => {
    expect(() => parseBackfillArgs([], { ...ENV, ANALYTICS_GROUP_START_ID: '0' })).toThrow(/T0|cutoff/i);
  });

  it('refuses when source and target are the same database', () => {
    expect(() => parseBackfillArgs([], { ...ENV, ANALYTICS_DATABASE_URL: ENV.INTENTS_DATABASE_URL })).toThrow(/same/i);
  });

  it('requires both URLs from the environment (never from the command line)', () => {
    expect(() => parseBackfillArgs([], { ...ENV, INTENTS_DATABASE_URL: undefined })).toThrow(/INTENTS_DATABASE_URL/);
    expect(() => parseBackfillArgs([], { ...ENV, ANALYTICS_DATABASE_URL: undefined })).toThrow(/ANALYTICS_DATABASE_URL/);
    expect(() => parseBackfillArgs(['--source-url', 'postgres://x/y'], ENV)).toThrow(/unknown/i);
  });

  it('rejects unknown flags and bad numbers', () => {
    expect(() => parseBackfillArgs(['--force'], ENV)).toThrow(/unknown/i);
    expect(() => parseBackfillArgs(['--batch-size', 'abc'], ENV)).toThrow(/batch size/i);
  });
});

describe('parseCompareArgs', () => {
  const now = new Date('2026-11-23T15:00:00Z');
  it('defaults to every whole day up to (excluding) today UTC, from --from', () => {
    const o = parseCompareArgs(['--from', '2026-10-01'], ENV, now);
    expect(o.from).toEqual(new Date('2026-10-01T00:00:00Z'));
    expect(o.toExclusive).toEqual(new Date('2026-11-23T00:00:00Z'));
  });
  it('takes an inclusive --to day', () => {
    const o = parseCompareArgs(['--from', '2026-10-01', '--to', '2026-10-31'], ENV, now);
    expect(o.toExclusive).toEqual(new Date('2026-11-01T00:00:00Z'));
  });
  it('needs --from, both URLs, distinct databases and valid dates', () => {
    expect(() => parseCompareArgs([], ENV, now)).toThrow(/--from/);
    expect(() => parseCompareArgs(['--from', '2026-10-01'], { ...ENV, ANALYTICS_DATABASE_URL: ENV.INTENTS_DATABASE_URL }, now)).toThrow(/same/i);
    expect(() => parseCompareArgs(['--from', '2026-13-45'], ENV, now)).toThrow(/date/i);
  });
});
