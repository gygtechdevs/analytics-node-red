import { describe, expect, it } from 'vitest';
import { FreeTierUseCase } from '../../src/application/use-cases/FreeTierUseCase';
import { monthInTimeZone, utcMonth } from '../../src/application/monthWindow';
import { summarizeFreeTier, type ServiceGroup } from '../../src/domain/freeTier';

const group = (overrides: Partial<ServiceGroup> = {}): ServiceGroup => ({
  numberId: '111',
  category: 'service',
  pricingType: 'free_customer_service',
  pricingSubtype: 'free_tier',
  billable: false,
  messages: 1,
  ...overrides,
});
const config = { limit: 1000, warningPercent: 80 };
const first = (groups: ServiceGroup[]) => summarizeFreeTier(groups, config)[0];

describe('summarizeFreeTier', () => {
  it.each([
    [799, 'ok', 201],
    [800, 'warning', 200],
    [999, 'warning', 1],
    [1000, 'exhausted', 0],
    [1200, 'exhausted', 0],
  ])('%i free messages -> %s', (messages, level, remaining) => {
    expect(first([group({ messages })])).toEqual({
      numberId: '111', freeUsed: messages, limit: 1000, remaining, paid: 0, entryPoint: 0, unpriced: 0, level,
    });
  });

  it('is exhausted as soon as Meta bills a service message, even if fewer free ones were captured', () => {
    expect(first([group({ messages: 10 }), group({ pricingType: 'regular', pricingSubtype: null, billable: true, messages: 3 })]))
      .toMatchObject({ freeUsed: 10, paid: 3, remaining: 0, level: 'exhausted' });
  });

  it('does not let free-entry-point messages consume the tier', () => {
    expect(first([group({ messages: 2 }), group({ pricingType: 'free_entry_point', pricingSubtype: null, messages: 900 })]))
      .toMatchObject({ freeUsed: 2, entryPoint: 900, level: 'ok' });
  });

  it('counts a free service message without subtype (stored before the subtype was captured)', () => {
    expect(first([group({ pricingSubtype: null, messages: 4 })])).toMatchObject({ freeUsed: 4 });
  });

  it('ignores other categories and reports messages without pricing apart', () => {
    expect(first([
      group({ category: 'Service', messages: 1 }),
      group({ category: 'utility', pricingType: 'regular', billable: true, messages: 50 }),
      group({ category: null, pricingType: null, pricingSubtype: null, billable: null, messages: 7 }),
    ])).toMatchObject({ freeUsed: 1, paid: 0, unpriced: 7 });
  });

  it('applies the limit per number and keeps unknown-number messages apart, without a limit or level', () => {
    const rows = summarizeFreeTier(
      [group({ numberId: null, messages: 5000 }), group({ numberId: '222', messages: 1 }), group({ numberId: '111', messages: 900 })],
      config,
    );
    expect(rows.map((r) => [r.numberId, r.freeUsed, r.limit, r.remaining, r.level])).toEqual([
      ['111', 900, 1000, 100, 'warning'],
      ['222', 1, 1000, 999, 'ok'],
      [null, 5000, null, null, 'unknown'],
    ]);
  });
});

describe('month windows', () => {
  it('resets at 00:00 in the messaging account timezone', () => {
    const before = monthInTimeZone(new Date('2026-12-01T02:59:59Z'), 'America/Argentina/Buenos_Aires');
    expect(before).toEqual({
      month: '2026-11', start: new Date('2026-11-01T03:00:00Z'), end: new Date('2026-12-01T03:00:00Z'),
    });
    expect(monthInTimeZone(new Date('2026-12-01T03:00:00Z'), 'America/Argentina/Buenos_Aires').month).toBe('2026-12');
  });

  it('handles daylight saving transitions and year ends', () => {
    expect(monthInTimeZone(new Date('2026-03-15T00:00:00Z'), 'America/New_York')).toEqual({
      month: '2026-03', start: new Date('2026-03-01T05:00:00Z'), end: new Date('2026-04-01T04:00:00Z'),
    });
    expect(utcMonth(new Date('2026-12-31T23:00:00Z'))).toEqual({
      month: '2026-12', start: new Date('2026-12-01T00:00:00Z'), end: new Date('2027-01-01T00:00:00Z'),
    });
  });
});

describe('FreeTierUseCase', () => {
  it('queries the current billing month and returns the configured limits', async () => {
    const ranges: unknown[] = [];
    const useCase = new FreeTierUseCase(
      { aggregate: async (range) => (ranges.push(range), [group({ messages: 3 })]) },
      { limit: 10, warningPercent: 50, timeZone: 'America/Argentina/Buenos_Aires' },
      () => new Date('2026-12-05T12:00:00Z'),
    );
    expect(await useCase.execute()).toMatchObject({
      month: '2026-12',
      timeZone: 'America/Argentina/Buenos_Aires',
      limit: 10,
      warningPercent: 50,
      numbers: [{ numberId: '111', freeUsed: 3, remaining: 7, level: 'ok' }],
    });
    expect(ranges).toEqual([{ from: new Date('2026-12-01T03:00:00Z'), to: new Date('2027-01-01T03:00:00Z') }]);
  });
});
