import { describe, expect, it } from 'vitest';
import { CostsUseCases } from '../../src/application/use-cases/CostsUseCases';
import { ApplicationError } from '../../src/application/errors/ApplicationError';
import type { CostGroup } from '../../src/domain/metaCost';
import { ModelUsagePricer } from '../../src/application/use-cases/ModelUsagePricer';
import { InMemoryBedrockPriceRepository } from '../fakes/InMemoryBedrockPriceRepository';
import { InMemoryModelUsageRepository } from '../fakes/InMemoryModelUsageRepository';
import { InMemoryMetaCostRepository } from '../fakes/InMemoryMetaCostRepository';
import { InMemoryRateCardRepository } from '../fakes/InMemoryRateCardRepository';

/** Rates are TEST-ONLY placeholders (not Meta prices). */
const NOW = new Date('2026-11-22T10:00:00.000Z');
const group = (overrides: Partial<CostGroup> = {}): CostGroup => ({
  day: '2026-11-05',
  country: 'AR',
  category: 'utility',
  pricingType: 'regular',
  billable: true,
  messages: 1,
  ...overrides,
});
const NO_PRICING = { category: null, pricingType: null, billable: null } as const;

async function build(groups: CostGroup[], rates: Array<[string, string, number, string]> = []) {
  const repository = new InMemoryRateCardRepository({ AR: 'Argentina', BR: 'Brazil', US: 'North America' });
  const csvLikeSave = async (effectiveFrom: string, sha: string, list: Array<[string, string, number]>) =>
    repository.saveImport({
      filename: 'f.csv',
      sha256: sha,
      currency: 'USD',
      effectiveFrom,
      importedBy: 'admin-1',
      rates: list.map(([market, category, rateUsd]) => ({ market, category: category as never, rateUsd })),
    });
  const byDate = new Map<string, Array<[string, string, number]>>();
  for (const [market, category, rateUsd, effectiveFrom] of rates) {
    byDate.set(effectiveFrom, [...(byDate.get(effectiveFrom) ?? []), [market, category, rateUsd]]);
  }
  let n = 0;
  for (const [date, list] of [...byDate.entries()].sort()) await csvLikeSave(date, `sha-${(n += 1)}`, list);
  const pricer = new ModelUsagePricer(new InMemoryModelUsageRepository(), new InMemoryBedrockPriceRepository());
  return new CostsUseCases(new InMemoryMetaCostRepository(groups), repository, pricer, () => NOW);
}
const RANGE = { from: '2026-11-01', to: '2026-11-30' };

describe('CostsUseCases.summary [R-MSG-8, S-MSG-2..6]', () => {
  const groups = [
    group({ messages: 2 }), // utility AR billable: 2 x 0.02
    group({ category: 'marketing', messages: 1 }), // marketing AR billable: 1 x 0.05
    group({ pricingType: 'free_customer_service', billable: false, messages: 3 }),
    group({ ...NO_PRICING, messages: 4 }),
    group({ country: 'BR', messages: 2 }), // no Brazil rate: unknown no_rate
    group({ country: null, messages: 1 }), // unknown market
  ];
  const rates: Array<[string, string, number, string]> = [
    ['Argentina', 'utility', 0.02, '2026-10-01'],
    ['Argentina', 'marketing', 0.05, '2026-10-01'],
  ];

  it('totals USD by known cost and reports billable, free and unknown message counts separately', async () => {
    const summary = await (await build(groups, rates)).summary(RANGE);
    expect(summary).toEqual({
      currency: 'USD',
      basis: 'list_rate',
      meta: {
        usd: 0.09,
        billable: 3,
        free: 3,
        unknown: 7,
        unknownByReason: { no_pricing: 4, no_market: 1, no_rate: 2 },
        estimateUsd: 0.04,
      },
      models: { usageRecorded: false, usd: 0, calls: 0, failedCalls: 0, unknownCalls: 0, inputTokens: 0, outputTokens: 0 },
      totalUsd: 0.09,
      rateCard: { effectiveFrom: '2026-10-01', importedAt: '2026-11-22T12:00:00.000Z' },
    });
  });

  it('never folds unknown messages into the total as 0: with no rate card everything paid is unknown', async () => {
    const summary = await (await build(groups, [])).summary(RANGE);
    expect(summary.meta).toMatchObject({ usd: 0, billable: 0, free: 3, unknown: 10 });
    expect(summary.meta.unknownByReason).toEqual({ no_pricing: 4, no_market: 1, no_rate: 5 });
    expect(summary.rateCard).toBeNull();
  });

  it('is a valid empty result with no data in range', async () => {
    const summary = await (await build([], rates)).summary(RANGE);
    expect(summary.meta).toEqual({ usd: 0, billable: 0, free: 0, unknown: 0, unknownByReason: { no_pricing: 0, no_market: 0, no_rate: 0 }, estimateUsd: 0 });
    expect(summary.totalUsd).toBe(0);
  });

  it('only counts messages inside the requested range', async () => {
    const useCases = await build([group({ day: '2026-10-31' }), group({ day: '2026-11-01' }), group({ day: '2026-12-01' })], rates);
    expect((await useCases.summary(RANGE)).meta.billable).toBe(1);
  });

  it('picks the rate card in force at the end of the range', async () => {
    const useCases = await build([], [
      ['Argentina', 'utility', 0.02, '2026-10-01'],
      ['Argentina', 'utility', 0.03, '2026-12-01'],
    ]);
    expect((await useCases.summary({ from: '2026-11-01', to: '2026-11-30' })).rateCard?.effectiveFrom).toBe('2026-10-01');
    expect((await useCases.summary({ from: '2026-11-01', to: '2026-12-05' })).rateCard?.effectiveFrom).toBe('2026-12-01');
    expect((await useCases.summary({ from: '2026-09-01', to: '2026-09-30' })).rateCard).toBeNull();
  });

  it('defaults to the last 30 days and validates the range like the analytics endpoints', async () => {
    const useCases = await build([group({ day: '2026-10-24' }), group({ day: '2026-10-23' })], rates);
    expect((await useCases.summary({})).meta.billable).toBe(1);
    await expect(useCases.summary({ from: '2026-11-10', to: '2026-11-01' })).rejects.toMatchObject({ statusCode: 400, message: 'from must not be after to' });
    await expect(useCases.summary({ from: 'nope' })).rejects.toBeInstanceOf(ApplicationError);
    await expect(useCases.summary({ from: '2024-01-01', to: '2026-11-01' })).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('CostsUseCases.daily [S-MSG-3]', () => {
  it('values each day at the rate in force on that day and zero-fills the empty days', async () => {
    const useCases = await build(
      [group({ day: '2026-11-30', messages: 1 }), group({ day: '2026-12-02', messages: 2 }), group({ day: '2026-12-02', ...NO_PRICING, messages: 5 })],
      [
        ['Argentina', 'utility', 0.02, '2026-10-01'],
        ['Argentina', 'utility', 0.03, '2026-12-01'],
      ],
    );
    expect(await useCases.daily({ from: '2026-11-30', to: '2026-12-03' })).toEqual([
      { date: '2026-11-30', metaUsd: 0.02, messages: 1, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0.02 },
      { date: '2026-12-01', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0 },
      { date: '2026-12-02', metaUsd: 0.06, messages: 7, unknown: 5, modelUsd: 0, modelUnknown: 0, totalUsd: 0.06 },
      { date: '2026-12-03', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0 },
    ]);
  });
});

describe('CostsUseCases.byCategory [S-MSG-11]', () => {
  const groups = [
    group({ messages: 2 }),
    group({ country: 'BR', messages: 1 }),
    group({ category: 'marketing', messages: 1 }),
    group({ pricingType: 'free_customer_service', billable: false, category: 'service', messages: 3 }),
    group({ ...NO_PRICING, messages: 2 }),
    group({ country: null, messages: 1 }),
  ];
  const rates: Array<[string, string, number, string]> = [
    ['Argentina', 'utility', 0.02, '2026-10-01'],
    ['Brazil', 'utility', 0.04, '2026-10-01'],
    ['Argentina', 'marketing', 0.05, '2026-10-01'],
  ];

  it('breaks costs down by category, market and country with unknown counts and the estimate flag', async () => {
    const rows = await (await build(groups, rates)).byCategory(RANGE);
    expect(rows.map((r) => r.category)).toEqual(['utility', 'marketing', 'service', 'unknown']);

    const utility = rows[0];
    expect(utility).toEqual({
      category: 'utility',
      messages: 4,
      billable: 3,
      free: 0,
      unknown: 1,
      usd: 0.08,
      estimate: true,
      byMarket: [
        { market: 'Argentina', messages: 2, unknown: 0, usd: 0.04 },
        { market: 'Brazil', messages: 1, unknown: 0, usd: 0.04 },
        { market: 'unknown', messages: 1, unknown: 1, usd: 0 },
      ],
      byCountry: [
        { country: 'AR', messages: 2, unknown: 0, usd: 0.04 },
        { country: 'BR', messages: 1, unknown: 0, usd: 0.04 },
        { country: 'unknown', messages: 1, unknown: 1, usd: 0 },
      ],
    });
    expect(rows[1]).toMatchObject({ category: 'marketing', usd: 0.05, estimate: false, billable: 1 });
    expect(rows[2]).toMatchObject({ category: 'service', free: 3, billable: 0, usd: 0, estimate: false });
    expect(rows[3]).toMatchObject({ category: 'unknown', messages: 2, unknown: 2, usd: 0 });
  });

  it('returns an empty list with no data in range', async () => {
    expect(await (await build([], rates)).byCategory(RANGE)).toEqual([]);
  });
});
