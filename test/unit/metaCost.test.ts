import { describe, expect, it } from 'vitest';
import type { RateRow } from '../../src/domain/repositories/RateCardRepository';
import { RateBook, priceGroup, toUsd, type CostGroup } from '../../src/domain/metaCost';

/** Rates below are TEST-ONLY placeholders (not Meta prices). */
const rate = (importId: number, market: string, category: string, rateUsd: number, effectiveFrom: string): RateRow => ({
  importId,
  market,
  category,
  rateUsd,
  effectiveFrom,
});
const COUNTRIES = new Map([
  ['AR', 'Argentina'],
  ['BR', 'Brazil'],
  ['US', 'North America'],
]);
const group = (overrides: Partial<CostGroup> = {}): CostGroup => ({
  day: '2026-11-05',
  country: 'AR',
  category: 'utility',
  pricingType: 'regular',
  billable: true,
  messages: 1,
  ...overrides,
});
const price = (g: CostGroup, rates: RateRow[] = [rate(1, 'Argentina', 'utility', 0.02, '2026-10-01')]) =>
  priceGroup(g, new RateBook(rates), COUNTRIES);

describe('priceGroup: rate effective at the message time [R-MSG-4, S-MSG-2,3]', () => {
  it('costs a billable utility message to Argentina at the rate in force', () => {
    const priced = price(group());
    expect(priced).toMatchObject({ status: 'billable', reason: null, market: 'Argentina', category: 'utility', messages: 1 });
    expect(toUsd(priced.nanoUsd)).toBe(0.02);
  });

  it('a later effective_from affects only later messages (inclusive on the day)', () => {
    const rates = [rate(1, 'Argentina', 'utility', 0.02, '2026-10-01'), rate(2, 'Argentina', 'utility', 0.03, '2026-12-01')];
    expect(toUsd(price(group({ day: '2026-11-30' }), rates).nanoUsd)).toBe(0.02);
    expect(toUsd(price(group({ day: '2026-12-01' }), rates).nanoUsd)).toBe(0.03);
    expect(toUsd(price(group({ day: '2026-12-02' }), rates).nanoUsd)).toBe(0.03);
  });

  it('is unknown (not 0) before the first rate takes effect', () => {
    const priced = price(group({ day: '2026-09-30' }));
    expect(priced).toMatchObject({ status: 'unknown', reason: 'no_rate', nanoUsd: 0 });
  });

  it('breaks an effective_from tie with the highest import id (a later correction wins)', () => {
    const rates = [rate(5, 'Argentina', 'utility', 0.05, '2026-10-01'), rate(4, 'Argentina', 'utility', 0.04, '2026-10-01')];
    expect(toUsd(price(group(), rates).nanoUsd)).toBe(0.05);
  });

  it('multiplies by the message count without floating point drift', () => {
    const rates = [rate(1, 'Argentina', 'utility', 0.0007, '2026-10-01')];
    expect(price(group({ messages: 3 }), rates).nanoUsd).toBe(3 * 70_000);
    expect(toUsd(price(group({ messages: 3 }), rates).nanoUsd)).toBe(0.0021);
  });

  it('prices the market and category it belongs to, not another', () => {
    const rates = [rate(1, 'Argentina', 'utility', 0.02, '2026-10-01'), rate(1, 'Brazil', 'utility', 0.07, '2026-10-01'), rate(1, 'Argentina', 'marketing', 0.09, '2026-10-01')];
    expect(toUsd(price(group({ country: 'BR' }), rates).nanoUsd)).toBe(0.07);
    expect(toUsd(price(group({ category: 'marketing' }), rates).nanoUsd)).toBe(0.09);
  });
});

describe('priceGroup: unknown is never zero [R-MSG-5, S-MSG-4,6]', () => {
  it('a message without pricing is unknown (no_pricing) and carries no value', () => {
    const priced = price(group({ category: null, pricingType: null, billable: null }));
    expect(priced).toMatchObject({ status: 'unknown', reason: 'no_pricing', nanoUsd: 0, category: 'unknown' });
  });

  it('billable pricing without a category is unknown (no_pricing)', () => {
    expect(price(group({ category: null })).reason).toBe('no_pricing');
  });

  it('a category/market with no rate row is unknown (no_rate)', () => {
    expect(price(group({ category: 'marketing' })).reason).toBe('no_rate');
    expect(price(group({ country: 'BR' })).reason).toBe('no_rate');
  });

  it('an unrecognised paid category is unknown (no_rate)', () => {
    expect(price(group({ category: 'weird_category' })).reason).toBe('no_rate');
  });

  it('a missing country is a missing market (no_market), even when other markets have rates', () => {
    const priced = price(group({ country: null }));
    expect(priced).toMatchObject({ status: 'unknown', reason: 'no_market', market: 'unknown' });
  });

  it('an unmapped country is priced as the Other market, and unknown when the card has no Other row', () => {
    const rates = [rate(1, 'Other', 'utility', 0.11, '2026-10-01')];
    const priced = price(group({ country: 'KZ' }), rates);
    expect(priced).toMatchObject({ status: 'billable', market: 'Other' });
    expect(toUsd(priced.nanoUsd)).toBe(0.11);
    expect(price(group({ country: 'KZ' })).reason).toBe('no_rate');
  });
});

describe('priceGroup: billable versus free [S-MSG-5]', () => {
  it('free_customer_service with billable=false is a known 0, needing no market or rate', () => {
    const priced = price(group({ pricingType: 'free_customer_service', billable: false, country: null }), []);
    expect(priced).toMatchObject({ status: 'free', reason: null, nanoUsd: 0 });
  });

  it('any free_* type is free; type=regular is billable even if the flag is missing', () => {
    expect(price(group({ pricingType: 'free_entry_point', billable: null }), []).status).toBe('free');
    expect(price(group({ pricingType: 'regular', billable: null })).status).toBe('billable');
  });

  it('without a type the billable flag decides', () => {
    expect(price(group({ pricingType: null, billable: false }), []).status).toBe('free');
    expect(toUsd(price(group({ pricingType: null, billable: true })).nanoUsd)).toBe(0.02);
  });

  it('a free message keeps its category for reporting and a category-less one is labelled unknown', () => {
    expect(price(group({ pricingType: 'free_customer_service', billable: false }), []).category).toBe('utility');
    expect(price(group({ pricingType: 'free_customer_service', billable: false, category: null }), []).category).toBe('unknown');
  });
});

describe('priceGroup: category normalisation and the estimate flag [S-MSG-11]', () => {
  it.each([
    ['utility', true],
    ['authentication', true],
    ['authentication-international', true],
    ['marketing', false],
    ['service', false],
  ])('%s -> estimate %s', (category, estimate) => {
    const rates = [
      rate(1, 'Argentina', 'utility', 0.1, '2026-10-01'),
      rate(1, 'Argentina', 'authentication', 0.1, '2026-10-01'),
      rate(1, 'Argentina', 'authentication_international', 0.1, '2026-10-01'),
      rate(1, 'Argentina', 'marketing', 0.1, '2026-10-01'),
      rate(1, 'Argentina', 'service', 0.1, '2026-10-01'),
    ];
    const priced = price(group({ category }), rates);
    expect(priced.status).toBe('billable');
    expect(priced.estimate).toBe(estimate);
    expect(priced.category).toBe(category.replace('-', '_'));
  });

  it('normalises case', () => {
    expect(price(group({ category: 'Utility' })).category).toBe('utility');
  });
});

describe('toUsd', () => {
  it('rounds to 6 decimals', () => {
    expect(toUsd(123_456_789)).toBe(1.234568);
    expect(toUsd(0)).toBe(0);
  });
});
