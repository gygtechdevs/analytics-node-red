import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ImportRateCardUseCase } from '../../src/application/use-cases/ImportRateCardUseCase';
import { ApplicationError } from '../../src/application/errors/ApplicationError';
import { parseRateCardFile } from '../../src/infrastructure/ratecards/parseRateCardFile';
import { TEST_ONLY_RATES, syntheticCsv, syntheticGrid, syntheticXlsx } from '../fixtures/rateCardFixtures';
import { InMemoryRateCardRepository } from '../fakes/InMemoryRateCardRepository';

const sha = (file: Buffer): string => createHash('sha256').update(file).digest('hex');
const markets = { AR: 'Argentina', BR: 'Brazil', CL: 'Chile', US: 'North America' };

const build = (parse = parseRateCardFile) => {
  const repository = new InMemoryRateCardRepository(markets);
  return { repository, useCase: new ImportRateCardUseCase(repository, parse) };
};
const upload = (file: Buffer, overrides: Record<string, unknown> = {}) => ({
  file,
  filename: 'list-rates-usd.csv',
  effectiveFrom: '2026-10-01',
  currency: 'USD',
  importedBy: 'admin-1',
  ...overrides,
});
const rejection = async (promise: Promise<unknown>): Promise<ApplicationError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApplicationError);
    return error as ApplicationError;
  }
  throw new Error('expected the import to be rejected');
};

describe('ImportRateCardUseCase: valid file [S-MSG-8]', () => {
  it('stores the file SHA-256, effective_from, currency and rows with the version, and returns them', async () => {
    const { repository, useCase } = build();
    const file = await syntheticXlsx(); // an XLSX uploaded under a .csv name
    const result = await useCase.execute(upload(file));
    expect(result).toEqual({ importId: 1, rows: 10, sha256: sha(file) });
    expect(repository.imports).toEqual([
      expect.objectContaining({
        sha256: sha(file),
        effectiveFrom: '2026-10-01',
        currency: 'USD',
        filename: 'list-rates-usd.csv',
        importedBy: 'admin-1',
        rowCount: 10,
      }),
    ]);
    const argentina = repository.rates.filter((r) => r.market === 'Argentina');
    expect(argentina).toHaveLength(5);
    expect(argentina.find((r) => r.category === 'utility')).toEqual(
      expect.objectContaining({ rateUsd: TEST_ONLY_RATES.Argentina.utility, importId: 1, effectiveFrom: '2026-10-01' }),
    );
  });

  it('accepts a CSV and a lower-case currency; stores the canonical market name from the country mapping', async () => {
    const { repository, useCase } = build();
    const grid = syntheticGrid();
    grid[6] = ['argentina', ...Object.values(TEST_ONLY_RATES.Argentina), 0.999];
    await useCase.execute(upload(syntheticCsv(grid), { currency: 'usd' }));
    expect(new Set(repository.rates.map((r) => r.market))).toEqual(new Set(['Argentina', 'Brazil']));
  });

  it('lets the Other catch-all market through even though no country maps to it', async () => {
    const { repository, useCase } = build();
    const grid = [...syntheticGrid(), ['Other', 1, 1, 1, 1, 1, 1]];
    await useCase.execute(upload(syntheticCsv(grid)));
    expect(repository.rates.some((r) => r.market === 'Other')).toBe(true);
  });
});

describe('ImportRateCardUseCase: idempotency [S-MSG-8]', () => {
  it('rejects the same file and effective_from a second time with 409 and creates no new version', async () => {
    const { repository, useCase } = build();
    const file = syntheticCsv();
    await useCase.execute(upload(file));
    const error = await rejection(useCase.execute(upload(file)));
    expect(error.statusCode).toBe(409);
    expect(error.message).toMatch(/already imported/i);
    expect(repository.imports).toHaveLength(1);
    expect(repository.rates).toHaveLength(10);
  });

  it('creates a new version for the same file with another effective_from, and for another file on the same date', async () => {
    const { repository, useCase } = build();
    const file = syntheticCsv();
    await useCase.execute(upload(file));
    await useCase.execute(upload(file, { effectiveFrom: '2026-12-01' }));
    const grid = syntheticGrid();
    grid[6] = ['Argentina', 9, 9, 9, 9, 9, 0.999];
    await useCase.execute(upload(syntheticCsv(grid)));
    expect(repository.imports.map((i) => [i.id, i.effectiveFrom])).toEqual([
      [1, '2026-10-01'],
      [2, '2026-12-01'],
      [3, '2026-10-01'],
    ]);
  });
});

describe('ImportRateCardUseCase: rejected input persists nothing [S-MSG-7,9]', () => {
  it.each([
    ['missing effectiveFrom', { effectiveFrom: undefined }, /effectiveFrom is required/],
    ['blank effectiveFrom', { effectiveFrom: '  ' }, /effectiveFrom is required/],
    ['malformed effectiveFrom', { effectiveFrom: '01/10/2026' }, /YYYY-MM-DD/],
    ['impossible effectiveFrom', { effectiveFrom: '2026-02-31' }, /not a valid date/],
    ['missing currency', { currency: undefined }, /currency is required/],
    ['EUR currency', { currency: 'EUR' }, /only USD/],
    ['ARS currency', { currency: 'ARS' }, /only USD/],
  ])('%s -> 400', async (_name, overrides, message) => {
    const { repository } = build();
    const parse = vi.fn(parseRateCardFile);
    const error = await rejection(new ImportRateCardUseCase(repository, parse).execute(upload(syntheticCsv(), overrides)));
    expect(error.statusCode).toBe(400);
    expect(error.message).toMatch(message);
    expect(parse).not.toHaveBeenCalled();
    expect(repository.imports).toHaveLength(0);
    expect(repository.rates).toHaveLength(0);
  });

  it('rejects a file whose header does not match with 422 and an error naming the header problem', async () => {
    const { repository, useCase } = build();
    const error = await rejection(useCase.execute(upload(Buffer.from('Country,Price\nChile,1\n'))));
    expect(error.statusCode).toBe(422);
    expect(error.message).toMatch(/header row/i);
    expect(error.message).toMatch(/Market/);
    expect(repository.imports).toHaveLength(0);
  });

  it('rejects an empty upload', async () => {
    const { repository, useCase } = build();
    const error = await rejection(useCase.execute(upload(Buffer.alloc(0))));
    expect(error.statusCode).toBe(422);
    expect(error.message).toMatch(/empty/i);
    expect(repository.imports).toHaveLength(0);
  });

  it('rejects markets the country mapping does not know, naming them, and stores nothing', async () => {
    const { repository, useCase } = build();
    const grid = [...syntheticGrid(), ['Atlantis', 1, 1, 1, 1, 1, 1], ['Narnia', 1, 1, 1, 1, 1, 1]];
    const error = await rejection(useCase.execute(upload(syntheticCsv(grid))));
    expect(error.statusCode).toBe(422);
    expect(error.message).toContain('Atlantis');
    expect(error.message).toContain('Narnia');
    expect(repository.imports).toHaveLength(0);
    expect(repository.rates).toHaveLength(0);
  });

  it('is all-or-nothing: a storage failure stores nothing and is not swallowed', async () => {
    const { repository, useCase } = build();
    repository.failNextSave = new Error('connection lost');
    await expect(useCase.execute(upload(syntheticCsv()))).rejects.toThrow('connection lost');
    expect(repository.imports).toHaveLength(0);
    expect(repository.rates).toHaveLength(0);
    await useCase.execute(upload(syntheticCsv())); // a retry then succeeds
    expect(repository.imports).toHaveLength(1);
  });
});
