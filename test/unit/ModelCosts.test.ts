import { describe, expect, it } from 'vitest';
import { CostsUseCases } from '../../src/application/use-cases/CostsUseCases';
import { ModelUsagePricer } from '../../src/application/use-cases/ModelUsagePricer';
import type { CostGroup } from '../../src/domain/metaCost';
import type { NewModelUsageEvent } from '../../src/domain/repositories/ModelUsageRepository';
import { InMemoryBedrockPriceRepository, SEED_BEDROCK_PRICES } from '../fakes/InMemoryBedrockPriceRepository';
import { InMemoryMetaCostRepository } from '../fakes/InMemoryMetaCostRepository';
import { InMemoryModelUsageRepository } from '../fakes/InMemoryModelUsageRepository';
import { InMemoryRateCardRepository } from '../fakes/InMemoryRateCardRepository';

const NOW = new Date('2026-11-22T10:00:00.000Z');
const NOVA = 'amazon.nova-micro-v1:0';
const TITAN = 'amazon.titan-embed-text-v2:0';
const RANGE = { from: '2026-11-01', to: '2026-11-30' };

let n = 0;
const event = (overrides: Partial<NewModelUsageEvent> = {}): NewModelUsageEvent => ({
  sourceId: `evt-${(n += 1)}`,
  occurredAt: new Date('2026-11-10T10:00:00.000Z'),
  modelId: NOVA,
  purpose: 'disambiguate',
  status: 'ok',
  inputTokens: 1000,
  outputTokens: 500,
  latencyMs: 100,
  ...overrides,
});
const titan = (overrides: Partial<NewModelUsageEvent> = {}) =>
  event({ modelId: TITAN, purpose: 'classify', inputTokens: 2000, outputTokens: 0, ...overrides });

async function build(events: NewModelUsageEvent[], prices = SEED_BEDROCK_PRICES, meta: CostGroup[] = []) {
  const usage = new InMemoryModelUsageRepository();
  await usage.insertMany(events);
  const pricer = new ModelUsagePricer(usage, new InMemoryBedrockPriceRepository(prices));
  return new CostsUseCases(new InMemoryMetaCostRepository(meta), new InMemoryRateCardRepository({ AR: 'Argentina' }), pricer, () => NOW);
}

describe('ModelUsagePricer', () => {
  it('aggregates usage in the window and values each day-group with the price in force that day', async () => {
    const usage = new InMemoryModelUsageRepository();
    await usage.insertMany([event(), event({ occurredAt: new Date('2026-10-31T23:00:00.000Z') }), event({ occurredAt: new Date('2026-12-01T00:00:00.000Z') })]);
    const pricer = new ModelUsagePricer(usage, new InMemoryBedrockPriceRepository());
    const priced = await pricer.priced({ from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-12-01T00:00:00.000Z') });
    expect(priced).toHaveLength(1);
    expect(priced[0]).toMatchObject({ day: '2026-11-10', modelId: NOVA, calls: 1, valuedCalls: 1, nanoUsd: 10500 });
  });

  it('exposes whether any usage exists in the window, even when it is all failures', async () => {
    const usage = new InMemoryModelUsageRepository();
    await usage.insertMany([event({ status: 'error', inputTokens: null, outputTokens: null })]);
    const pricer = new ModelUsagePricer(usage, new InMemoryBedrockPriceRepository());
    const priced = await pricer.priced({ from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-12-01T00:00:00.000Z') });
    expect(priced).toHaveLength(1);
    expect(priced[0]).toMatchObject({ calls: 0, failedCalls: 1 });
  });
});

describe('CostsUseCases.byModel [R-MOD-6, R-MOD-7, S-MOD-1,2,7,8]', () => {
  it('returns an empty list marked usageRecorded:false when there is no usage (SEMANTIC_ENABLED=false) [S-MOD-7]', async () => {
    expect(await (await build([])).byModel(RANGE)).toEqual({
      currency: 'USD',
      basis: 'list_rate',
      usageRecorded: false,
      totalUsd: 0,
      unknownCalls: 0,
      models: [],
    });
  });

  it('costs Nova (in+out) and Titan (in) per model and purpose, summing tokens [S-MOD-1,2]', async () => {
    const out = await (await build([event(), event(), titan()])).byModel(RANGE);
    expect(out.usageRecorded).toBe(true);
    expect(out.models).toEqual([
      { modelId: NOVA, purpose: 'disambiguate', calls: 2, failedCalls: 0, unknownCalls: 0, inputTokens: 2000, outputTokens: 1000, usd: 0.00021 },
      { modelId: TITAN, purpose: 'classify', calls: 1, failedCalls: 0, unknownCalls: 0, inputTokens: 2000, outputTokens: 0, usd: 0.00004 },
    ]);
    expect(out.totalUsd).toBe(0.00025);
    expect(out.unknownCalls).toBe(0);
  });

  it('keeps purposes of the same model apart and orders rows by cost then name', async () => {
    const out = await (await build([titan({ purpose: 'example_embed', inputTokens: 100_000 }), titan({ purpose: 'classify' }), titan({ purpose: 'admin', inputTokens: 1 })])).byModel(RANGE);
    expect(out.models.map((m) => [m.purpose, m.usd])).toEqual([
      ['example_embed', 0.002],
      ['classify', 0.00004],
      ['admin', 0],
    ]);
  });

  it('reports usd as null (unknown), never 0, for a model with no price row [S-MOD-8]', async () => {
    const out = await (await build([event({ modelId: 'amazon.nova-lite-v1:0' }), event()])).byModel(RANGE);
    const lite = out.models.find((m) => m.modelId === 'amazon.nova-lite-v1:0');
    expect(lite).toMatchObject({ calls: 1, unknownCalls: 1, usd: null });
    expect(out.unknownCalls).toBe(1);
    expect(out.totalUsd).toBe(0.000105); // only the priced model contributes
  });

  it('reports usd as null for usage before the first price effective date', async () => {
    const out = await (await build([event({ occurredAt: new Date('2026-10-20T10:00:00.000Z') })])).byModel({ from: '2026-10-01', to: '2026-10-31' });
    expect(out.models[0]).toMatchObject({ unknownCalls: 1, usd: null });
  });

  it('counts calls without token counts as unknown and values the rest of the same row', async () => {
    const out = await (await build([event(), event({ inputTokens: null, outputTokens: null })])).byModel(RANGE);
    expect(out.models[0]).toMatchObject({ calls: 2, unknownCalls: 1, inputTokens: 1000, outputTokens: 500, usd: 0.000105 });
  });

  it('counts failed calls separately and does not value them', async () => {
    const out = await (await build([event(), event({ status: 'error', inputTokens: null, outputTokens: null })])).byModel(RANGE);
    expect(out.models[0]).toMatchObject({ calls: 1, failedCalls: 1, unknownCalls: 0, usd: 0.000105 });
  });

  it('values each day at the price in force that day [S-MOD-5]', async () => {
    const prices = [
      ...SEED_BEDROCK_PRICES,
      { importId: 2, modelId: NOVA, region: 'us-east-1', direction: 'input' as const, usdPer1k: 0.00007, effectiveFrom: '2026-12-01' },
      { importId: 2, modelId: NOVA, region: 'us-east-1', direction: 'output' as const, usdPer1k: 0.00028, effectiveFrom: '2026-12-01' },
    ];
    const events = [event({ occurredAt: new Date('2026-11-30T10:00:00.000Z') }), event({ occurredAt: new Date('2026-12-02T10:00:00.000Z') })];
    const out = await (await build(events, prices)).byModel({ from: '2026-11-30', to: '2026-12-03' });
    expect(out.models).toHaveLength(1);
    expect(out.models[0]).toMatchObject({ calls: 2, usd: 0.000315 }); // 0.000105 + 0.00021
  });

  it('validates the range like the other cost endpoints', async () => {
    const useCases = await build([]);
    await expect(useCases.byModel({ from: '2026-11-10', to: '2026-11-01' })).rejects.toMatchObject({ statusCode: 400, message: 'from must not be after to' });
  });
});

describe('CostsUseCases.summary().models and daily().modelUsd', () => {
  it('summary.models is an empty, explicitly-unrecorded block when there is no usage, and totalUsd is Meta only', async () => {
    const summary = await (await build([])).summary(RANGE);
    expect(summary.models).toEqual({ usageRecorded: false, usd: 0, calls: 0, failedCalls: 0, unknownCalls: 0, inputTokens: 0, outputTokens: 0 });
    expect(summary.totalUsd).toBe(0);
  });

  it('summary.models totals the model block and totalUsd adds Meta and model costs', async () => {
    const meta: CostGroup[] = [{ day: '2026-11-05', country: 'AR', category: 'marketing', pricingType: 'regular', billable: true, messages: 1 }];
    const usage = new InMemoryModelUsageRepository();
    await usage.insertMany([event(), titan(), event({ modelId: 'amazon.nova-lite-v1:0' })]);
    const rates = new InMemoryRateCardRepository({ AR: 'Argentina' });
    await rates.saveImport({
      filename: 'f.csv', sha256: 'a', currency: 'USD', effectiveFrom: '2026-10-01', importedBy: 'admin',
      rates: [{ market: 'Argentina', category: 'marketing', rateUsd: 0.05 }],
    });
    const useCases = new CostsUseCases(
      new InMemoryMetaCostRepository(meta),
      rates,
      new ModelUsagePricer(usage, new InMemoryBedrockPriceRepository()),
      () => NOW,
    );
    const summary = await useCases.summary(RANGE);
    expect(summary.meta.usd).toBe(0.05);
    expect(summary.models).toEqual({ usageRecorded: true, usd: 0.000145, calls: 3, failedCalls: 0, unknownCalls: 1, inputTokens: 4000, outputTokens: 1000 });
    expect(summary.totalUsd).toBe(0.050145);
  });

  it('daily adds modelUsd and modelUnknown per day and folds model cost into totalUsd, zero-filling empty days', async () => {
    const out = await (await build([event({ occurredAt: new Date('2026-11-11T10:00:00.000Z') }), event({ occurredAt: new Date('2026-11-11T11:00:00.000Z'), modelId: 'amazon.nova-lite-v1:0' })])).daily({ from: '2026-11-10', to: '2026-11-12' });
    expect(out).toEqual([
      { date: '2026-11-10', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0 },
      { date: '2026-11-11', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0.000105, modelUnknown: 1, totalUsd: 0.000105 },
      { date: '2026-11-12', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0 },
    ]);
  });
});
