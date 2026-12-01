import { describe, expect, it } from 'vitest';
import { MAX_RATE_ROWS, RateCardError, parseRateGrid } from '../../src/domain/rateCard';
import { SYNTHETIC_HEADER, TEST_ONLY_RATES, syntheticGrid } from '../fixtures/rateCardFixtures';

const rateOf = (card: ReturnType<typeof parseRateGrid>, market: string, category: string): number | undefined =>
  card.rates.find((r) => r.market === market && r.category === category)?.rateUsd;

const failure = (grid: unknown[][]): RateCardError => {
  try {
    parseRateGrid(grid);
  } catch (error) {
    if (error instanceof RateCardError) return error;
    throw error;
  }
  throw new Error('expected the grid to be rejected');
};

describe('parseRateGrid: synthetic Meta-like layout [S-MSG-7,9]', () => {
  it('skips title rows, reads the line-break header and returns one rate per market and category', () => {
    const card = parseRateGrid(syntheticGrid());
    expect(card.markets).toEqual(['Argentina', 'Brazil']);
    expect(card.headerRow).toBe(6);
    expect(card.rates).toHaveLength(10);
    expect(rateOf(card, 'Argentina', 'marketing')).toBe(TEST_ONLY_RATES.Argentina.marketing);
    expect(rateOf(card, 'Argentina', 'authentication_international')).toBe(TEST_ONLY_RATES.Argentina.authenticationInternational);
    expect(rateOf(card, 'Brazil', 'service')).toBe(TEST_ONLY_RATES.Brazil.service);
  });

  it('excludes the per-token Meta Business Agent column', () => {
    const card = parseRateGrid(syntheticGrid());
    expect(card.rates.some((r) => r.rateUsd === 0.999)).toBe(false);
    expect(new Set(card.rates.map((r) => r.category))).toEqual(
      new Set(['marketing', 'utility', 'authentication', 'authentication_international', 'service']),
    );
  });

  it('is tolerant to header case, spacing and a different header row position', () => {
    const grid = [
      ...Array.from({ length: 9 }, () => ['title']),
      ['  MARKET ', 'marketing', 'UTILITY', 'Authentication', 'Service'],
      ['Chile', 0.1, 0.2, 0.3, 0.4],
    ];
    const card = parseRateGrid(grid);
    expect(card.headerRow).toBe(10);
    expect(rateOf(card, 'Chile', 'utility')).toBe(0.2);
    expect(rateOf(card, 'Chile', 'authentication_international')).toBeUndefined();
  });

  it('accepts authentication-international written with a space or a hyphen and no line break', () => {
    for (const label of ['Authentication-International', 'Authentication International', 'authentication - international']) {
      const card = parseRateGrid([['Market', 'Marketing', 'Utility', 'Authentication', label, 'Service'], ['Chile', 1, 2, 3, 4, 5]]);
      expect(rateOf(card, 'Chile', 'authentication_international'), label).toBe(4);
    }
  });

  it('parses text amounts with $ and spaces; n/a and blanks mean no rate, never 0', () => {
    const card = parseRateGrid([
      SYNTHETIC_HEADER,
      ['Chile', '$0.0250', ' 0.5 ', 'n/a', '', '-'],
    ]);
    expect(rateOf(card, 'Chile', 'marketing')).toBe(0.025);
    expect(rateOf(card, 'Chile', 'utility')).toBe(0.5);
    expect(rateOf(card, 'Chile', 'authentication')).toBeUndefined();
    expect(rateOf(card, 'Chile', 'authentication_international')).toBeUndefined();
    expect(rateOf(card, 'Chile', 'service')).toBeUndefined();
    expect(card.rates).toHaveLength(2);
  });

  it('keeps an explicit 0 rate (a real free category) as a rate of 0', () => {
    const card = parseRateGrid([SYNTHETIC_HEADER, ['Chile', 0, '0.00', 1, 1, 1]]);
    expect(rateOf(card, 'Chile', 'marketing')).toBe(0);
    expect(rateOf(card, 'Chile', 'utility')).toBe(0);
  });

  it('normalizes line breaks and spacing inside market names', () => {
    const card = parseRateGrid([SYNTHETIC_HEADER, ['Rest of\nAsia   Pacific ', 1, 1, 1, 1, 1]]);
    expect(card.markets).toEqual(['Rest of Asia Pacific']);
  });

  it('stops at the first blank row after the data so footnotes are ignored', () => {
    const card = parseRateGrid([SYNTHETIC_HEADER, ['Chile', 1, 1, 1, 1, 1], [], ['* Footnote text that is not a market']]);
    expect(card.markets).toEqual(['Chile']);
  });

  it('skips and counts market rows that carry no rate at all', () => {
    const card = parseRateGrid([SYNTHETIC_HEADER, ['Chile', 1, 1, 1, 1, 1], ['Note: see terms', null, null, null, null, null]]);
    expect(card.markets).toEqual(['Chile']);
    expect(card.skippedRows).toBe(1);
  });
});

describe('parseRateGrid: rejects an unexpected layout with a clear error [S-MSG-7,9]', () => {
  it('rejects a grid with no Market header row, naming the problem', () => {
    const error = failure([['Country', 'Price'], ['Chile', 1]]);
    expect(error.message).toMatch(/header row/i);
    expect(error.message).toMatch(/Market/);
  });

  it.each(['Marketing', 'Utility', 'Authentication', 'Service'])('rejects a header missing the %s column', (missing) => {
    const header = SYNTHETIC_HEADER.filter((h) => h !== missing);
    expect(failure([header, ['Chile', 1, 1, 1, 1, 1]]).message).toContain(missing);
  });

  it('rejects an ambiguous header with a repeated rate column', () => {
    const error = failure([[...SYNTHETIC_HEADER, 'Utility'], ['Chile', 1, 1, 1, 1, 1, 1, 1]]);
    expect(error.message).toMatch(/more than once/i);
    expect(error.message).toContain('Utility');
  });

  it('does not search for the header beyond the first 15 rows', () => {
    const grid = [...Array.from({ length: 15 }, () => ['title']), SYNTHETIC_HEADER, ['Chile', 1, 1, 1, 1, 1]];
    expect(failure(grid).message).toMatch(/header row/i);
  });

  it('rejects a header that declares a non-USD currency', () => {
    const error = failure([['Market', 'Marketing (EUR)', 'Utility', 'Authentication', 'Service'], ['Chile', 1, 1, 1, 1]]);
    expect(error.message).toMatch(/EUR/);
    expect(error.message).toMatch(/USD/);
  });

  it('accepts a header that declares USD', () => {
    const card = parseRateGrid([['Market', 'Marketing (USD)', 'Utility (USD)', 'Authentication', 'Service'], ['Chile', 1, 2, 3, 4]]);
    expect(rateOf(card, 'Chile', 'utility')).toBe(2);
  });

  it('rejects a non-numeric rate, naming the row, column and value', () => {
    const error = failure([SYNTHETIC_HEADER, ['Chile', 1, 'abc', 1, 1, 1]]);
    expect(error.message).toContain('row 2');
    expect(error.message).toContain('Utility');
    expect(error.message).toContain('abc');
  });

  it.each([-0.5, '-0.5', 1e9, '0.123456789', '0,0044'])('rejects the implausible rate %s', (value) => {
    expect(failure([SYNTHETIC_HEADER, ['Chile', value, 1, 1, 1, 1]]).message).toMatch(/row 2.*Marketing/i);
  });

  it('rejects a market listed twice', () => {
    const error = failure([SYNTHETIC_HEADER, ['Chile', 1, 1, 1, 1, 1], ['chile', 2, 2, 2, 2, 2]]);
    expect(error.message).toMatch(/more than once/i);
    expect(error.message).toContain('Chile');
  });

  it('rejects a card without any rate', () => {
    expect(failure([SYNTHETIC_HEADER, ['Chile', 'n/a', 'n/a', 'n/a', 'n/a', 'n/a']]).message).toMatch(/no rates/i);
  });

  it(`rejects more than ${MAX_RATE_ROWS} data rows`, () => {
    const rows = Array.from({ length: MAX_RATE_ROWS + 1 }, (_, i) => [`Market ${i}`, 1, 1, 1, 1, 1]);
    expect(failure([SYNTHETIC_HEADER, ...rows]).message).toMatch(/too many rows/i);
    const ok = Array.from({ length: MAX_RATE_ROWS }, (_, i) => [`Market ${i}`, 1, 1, 1, 1, 1]);
    expect(parseRateGrid([SYNTHETIC_HEADER, ...ok]).markets).toHaveLength(MAX_RATE_ROWS);
  });
});
