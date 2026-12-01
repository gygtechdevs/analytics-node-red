import { describe, expect, it } from 'vitest';
import { BedrockPriceBook, PRICING_REGION, priceUsageGroup, type UsageGroup } from '../../src/domain/modelCost';
import { toUsd } from '../../src/domain/metaCost';
import type { BedrockPriceRow } from '../../src/domain/repositories/BedrockPriceRepository';

const NOVA = 'amazon.nova-micro-v1:0';
const TITAN = 'amazon.titan-embed-text-v2:0';

const price = (overrides: Partial<BedrockPriceRow>): BedrockPriceRow => ({
  importId: 1,
  modelId: NOVA,
  region: 'us-east-1',
  direction: 'input',
  usdPer1k: 0.000035,
  effectiveFrom: '2026-11-01',
  ...overrides,
});

/** The verified seed (migration 005). */
const SEED: BedrockPriceRow[] = [
  price({ direction: 'input', usdPer1k: 0.000035 }),
  price({ direction: 'output', usdPer1k: 0.00014 }),
  price({ modelId: TITAN, direction: 'input', usdPer1k: 0.00002 }),
];

const usage = (overrides: Partial<UsageGroup> = {}): UsageGroup => ({
  day: '2026-11-22',
  modelId: NOVA,
  purpose: 'disambiguate',
  calls: 1,
  failedCalls: 0,
  unknownCalls: 0,
  inputTokens: 1000,
  outputTokens: 500,
  ...overrides,
});

describe('BedrockPriceBook [R-MOD-5, S-MOD-5]', () => {
  it('prices only the us-east-1 region (R-MOD-4)', () => {
    expect(PRICING_REGION).toBe('us-east-1');
    const book = new BedrockPriceBook([price({ region: 'eu-west-1', usdPer1k: 9 }), price({ importId: 2 })]);
    expect(book.effectivePrice(NOVA, 'input', '2026-11-22')?.usdPer1k).toBe(0.000035);
  });

  it('picks the greatest effective_from <= day, so a new version only affects later days [S-MOD-5]', () => {
    const book = new BedrockPriceBook([price({}), price({ importId: 2, effectiveFrom: '2026-12-01', usdPer1k: 0.00005 })]);
    expect(book.effectivePrice(NOVA, 'input', '2026-11-30')?.usdPer1k).toBe(0.000035);
    expect(book.effectivePrice(NOVA, 'input', '2026-12-01')?.usdPer1k).toBe(0.00005);
    expect(book.effectivePrice(NOVA, 'input', '2027-01-15')?.usdPer1k).toBe(0.00005);
  });

  it('has no price before the first effective_from, or for another model or direction', () => {
    const book = new BedrockPriceBook(SEED);
    expect(book.effectivePrice(NOVA, 'input', '2026-10-31')).toBeNull();
    expect(book.effectivePrice('amazon.nova-pro-v1:0', 'input', '2026-11-22')).toBeNull();
    expect(book.effectivePrice(TITAN, 'output', '2026-11-22')).toBeNull();
  });

  it('breaks an effective_from tie with the highest import id, regardless of input order', () => {
    const rows = [price({ importId: 3, usdPer1k: 0.0003 }), price({ importId: 5, usdPer1k: 0.0005 }), price({ importId: 4, usdPer1k: 0.0004 })];
    expect(new BedrockPriceBook(rows).effectivePrice(NOVA, 'input', '2026-11-22')?.usdPer1k).toBe(0.0005);
    expect(new BedrockPriceBook([...rows].reverse()).effectivePrice(NOVA, 'input', '2026-11-22')?.usdPer1k).toBe(0.0005);
  });
});

describe('priceUsageGroup', () => {
  const book = new BedrockPriceBook(SEED);

  it('costs Nova input and output tokens: 1000 in + 500 out = 0.000105 USD [S-MOD-1]', () => {
    const priced = priceUsageGroup(usage(), book);
    expect(toUsd(priced.nanoUsd)).toBe(0.000105);
    expect(priced).toMatchObject({ valuedCalls: 1, unknownNoTokens: 0, unknownNoPrice: 0, inputTokens: 1000, outputTokens: 500 });
  });

  it('costs Titan input tokens: 2000 tokens = 0.00004 USD, with no output price needed for 0 output [S-MOD-2]', () => {
    const priced = priceUsageGroup(usage({ modelId: TITAN, purpose: 'classify', inputTokens: 2000, outputTokens: 0 }), book);
    expect(toUsd(priced.nanoUsd)).toBe(0.00004);
    expect(priced).toMatchObject({ valuedCalls: 1, unknownNoPrice: 0 });
  });

  it('sums many calls without drift: 3 calls of 1000/500 and a different day price', () => {
    const priced = priceUsageGroup(usage({ calls: 3, inputTokens: 3000, outputTokens: 1500 }), book);
    expect(toUsd(priced.nanoUsd)).toBe(0.000315);
    expect(priced.valuedCalls).toBe(3);
  });

  it('keeps earlier events on the old price when a new version lands later [S-MOD-5]', () => {
    const versioned = new BedrockPriceBook([
      ...SEED,
      price({ importId: 2, effectiveFrom: '2026-12-01', direction: 'input', usdPer1k: 0.00007 }),
      price({ importId: 2, effectiveFrom: '2026-12-01', direction: 'output', usdPer1k: 0.00028 }),
    ]);
    expect(toUsd(priceUsageGroup(usage({ day: '2026-11-30' }), versioned).nanoUsd)).toBe(0.000105);
    expect(toUsd(priceUsageGroup(usage({ day: '2026-12-01' }), versioned).nanoUsd)).toBe(0.00021);
  });

  it('is unknown, never 0, when no price is in force for a model that has tokens [S-MOD-8]', () => {
    const priced = priceUsageGroup(usage({ modelId: 'amazon.nova-lite-v1:0', calls: 2, inputTokens: 10, outputTokens: 5 }), book);
    expect(priced).toMatchObject({ nanoUsd: 0, valuedCalls: 0, unknownNoPrice: 2, unknownNoTokens: 0 });
  });

  it('is unknown before the first effective date (usage predates the price list)', () => {
    const priced = priceUsageGroup(usage({ day: '2026-10-31' }), book);
    expect(priced).toMatchObject({ valuedCalls: 0, unknownNoPrice: 1 });
  });

  it('is unknown when only one direction is priced and the other has tokens', () => {
    const inputOnly = new BedrockPriceBook([price({ direction: 'input' })]);
    const priced = priceUsageGroup(usage({ inputTokens: 1000, outputTokens: 500 }), inputOnly);
    expect(priced).toMatchObject({ nanoUsd: 0, valuedCalls: 0, unknownNoPrice: 1 });
  });

  it('counts calls with unknown token counts as unknown without valuing them, valuing the rest', () => {
    const mixed = priceUsageGroup(usage({ calls: 3, unknownCalls: 1, inputTokens: 2000, outputTokens: 1000 }), book);
    expect(mixed).toMatchObject({ valuedCalls: 2, unknownNoTokens: 1, unknownNoPrice: 0 });
    expect(toUsd(mixed.nanoUsd)).toBe(0.00021);
    const allUnknown = priceUsageGroup(usage({ calls: 2, unknownCalls: 2, inputTokens: 0, outputTokens: 0 }), book);
    expect(allUnknown).toMatchObject({ nanoUsd: 0, valuedCalls: 0, unknownNoTokens: 2, unknownNoPrice: 0 });
  });

  it('does not value failed calls (they are reported, not billed)', () => {
    const priced = priceUsageGroup(usage({ calls: 0, failedCalls: 4, inputTokens: 0, outputTokens: 0 }), book);
    expect(priced).toMatchObject({ failedCalls: 4, nanoUsd: 0, valuedCalls: 0, unknownNoTokens: 0, unknownNoPrice: 0 });
  });
});
