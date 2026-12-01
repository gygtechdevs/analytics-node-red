import { describe, expect, it } from 'vitest';
import { PgMetaCostRepository } from '../../src/infrastructure/repositories/PgMetaCostRepository';

const fakePool = (rows: unknown[]) => {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const pool = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values });
      return { rows };
    },
  };
  return { calls, repository: new PgMetaCostRepository(pool as never) };
};
const range = { from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-12-01T00:00:00.000Z') };

describe('PgMetaCostRepository.aggregate', () => {
  it('aggregates wa_status_events by UTC day and priced attributes inside the half-open range', async () => {
    const { calls, repository } = fakePool([]);
    await repository.aggregate(range);
    const sql = calls[0]?.text ?? '';
    expect(sql).toContain('FROM wa_status_events');
    expect(sql).toMatch(/COALESCE\(billed_at, first_status_at\) AT TIME ZONE 'UTC'/);
    expect(sql).toMatch(/GROUP BY 1, 2, 3, 4, 5/);
    expect(sql).toMatch(/billed_at >= \$1 AND billed_at < \$2/);
    expect(sql).toMatch(/billed_at IS NULL AND first_status_at >= \$1 AND first_status_at < \$2/);
    expect(calls[0]?.values).toEqual([range.from, range.to]);
  });

  it('maps rows to cost groups, keeping NULL pricing as null (unknown) and counting messages as numbers', async () => {
    const { repository } = fakePool([
      { day: '2026-11-05', country: 'AR', pricing_category: 'utility', pricing_type: 'regular', billable: true, messages: 2 },
      { day: '2026-11-06', country: null, pricing_category: null, pricing_type: null, billable: null, messages: '5' },
    ]);
    expect(await repository.aggregate(range)).toEqual([
      { day: '2026-11-05', country: 'AR', category: 'utility', pricingType: 'regular', billable: true, messages: 2 },
      { day: '2026-11-06', country: null, category: null, pricingType: null, billable: null, messages: 5 },
    ]);
  });

  it('never references a phone number or recipient', async () => {
    const { calls, repository } = fakePool([]);
    await repository.aggregate(range);
    expect(calls[0]?.text).not.toMatch(/phone|recipient/i);
  });
});
