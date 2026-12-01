import { describe, expect, it } from 'vitest';
import type { NewRateImport } from '../../src/domain/repositories/RateCardRepository';
import { PgRateCardRepository } from '../../src/infrastructure/repositories/PgRateCardRepository';

interface Call {
  text: string;
  values?: unknown[];
}

/** Records every statement; `respond` supplies rows (and may throw) per statement. */
function fakePool(respond: (text: string, values?: unknown[]) => { rows: unknown[] } = () => ({ rows: [] })) {
  const calls: Call[] = [];
  let released = 0;
  const run = async (text: string, values?: unknown[]) => {
    calls.push({ text, ...(values ? { values } : {}) });
    return respond(text, values);
  };
  const pool = {
    query: run,
    connect: async () => ({ query: run, release: () => void (released += 1) }),
  };
  return { calls, released: () => released, repository: new PgRateCardRepository(pool as never) };
}

const input: NewRateImport = {
  filename: 'list-rates.csv',
  sha256: 'a'.repeat(64),
  currency: 'USD',
  effectiveFrom: '2026-10-01',
  importedBy: 'admin-1',
  rates: [
    { market: 'Argentina', category: 'utility', rateUsd: 0.0022 },
    { market: 'Brazil', category: 'marketing', rateUsd: 0.0222 },
  ],
};
const statements = (calls: Call[]) => calls.map((c) => c.text.split(/\s+/)[0]);

describe('PgRateCardRepository.saveImport is atomic [R-MSG-7]', () => {
  it('inserts the import and every rate inside one transaction and returns the new id', async () => {
    const { calls, repository, released } = fakePool((text) =>
      text.startsWith('INSERT INTO price_imports') ? { rows: [{ id: '7' }] } : { rows: [] },
    );
    expect(await repository.saveImport(input)).toEqual({ status: 'created', importId: 7 });
    expect(statements(calls)).toEqual(['BEGIN', 'INSERT', 'INSERT', 'COMMIT']);
    const header = calls[1];
    expect(header?.text).toContain('ON CONFLICT (kind, file_sha256, effective_from) DO NOTHING');
    expect(header?.values).toEqual(['meta', 'upload', 'a'.repeat(64), 'list-rates.csv', 'USD', '2026-10-01', 'admin-1', 2]);
    const rates = calls[2];
    expect(rates?.text).toContain('INSERT INTO wa_rates');
    expect(rates?.values).toEqual([7, 'Argentina', 'utility', 'USD', 0.0022, '2026-10-01', 7, 'Brazil', 'marketing', 'USD', 0.0222, '2026-10-01']);
    expect(released()).toBe(1);
  });

  it('reports a duplicate (same sha + effective_from) without storing any rate and rolls back', async () => {
    const { calls, repository, released } = fakePool();
    expect(await repository.saveImport(input)).toEqual({ status: 'duplicate' });
    expect(statements(calls)).toEqual(['BEGIN', 'INSERT', 'ROLLBACK']);
    expect(calls.some((c) => c.text.includes('wa_rates'))).toBe(false);
    expect(released()).toBe(1);
  });

  it('rolls back, releases the connection and rethrows when the rates insert fails', async () => {
    const { calls, repository, released } = fakePool((text) => {
      if (text.startsWith('INSERT INTO price_imports')) return { rows: [{ id: '3' }] };
      if (text.startsWith('INSERT INTO wa_rates')) throw new Error('disk full');
      return { rows: [] };
    });
    await expect(repository.saveImport(input)).rejects.toThrow('disk full');
    expect(statements(calls)).toEqual(['BEGIN', 'INSERT', 'INSERT', 'ROLLBACK']);
    expect(calls.some((c) => c.text === 'COMMIT')).toBe(false);
    expect(released()).toBe(1);
  });
});

describe('PgRateCardRepository reads', () => {
  it('lists the distinct markets of the country mapping', async () => {
    const { calls, repository } = fakePool(() => ({ rows: [{ market: 'Argentina' }, { market: 'Brazil' }] }));
    expect(await repository.listMarkets()).toEqual(['Argentina', 'Brazil']);
    expect(calls[0]?.text).toContain('SELECT DISTINCT market FROM country_market');
  });

  it('maps the country table to a lookup', async () => {
    const { repository } = fakePool(() => ({ rows: [{ country: 'AR', market: 'Argentina' }, { country: 'US', market: 'North America' }] }));
    expect(await repository.listCountryMarkets()).toEqual(new Map([['AR', 'Argentina'], ['US', 'North America']]));
  });

  it('returns rates with numeric amounts, numeric ids and date-only effective_from text', async () => {
    const { calls, repository } = fakePool(() => ({
      rows: [{ import_id: '2', market: 'Argentina', category: 'utility', rate_usd: '0.00220000', effective_from: '2026-10-01' }],
    }));
    expect(await repository.listRates()).toEqual([
      { importId: 2, market: 'Argentina', category: 'utility', rateUsd: 0.0022, effectiveFrom: '2026-10-01' },
    ]);
    expect(calls[0]?.text).toContain('effective_from::text');
  });

  it('lists imports newest first with ISO timestamps', async () => {
    const { calls, repository } = fakePool(() => ({
      rows: [
        {
          id: '2',
          filename: 'a.csv',
          file_sha256: 'f'.repeat(64),
          currency: 'USD',
          effective_from: '2026-12-01',
          imported_by: 'admin-1',
          imported_at: new Date('2026-11-22T12:00:00.000Z'),
          row_count: 31,
        },
      ],
    }));
    expect(await repository.listImports()).toEqual([
      {
        id: 2,
        filename: 'a.csv',
        sha256: 'f'.repeat(64),
        currency: 'USD',
        effectiveFrom: '2026-12-01',
        importedBy: 'admin-1',
        importedAt: '2026-11-22T12:00:00.000Z',
        rowCount: 31,
      },
    ]);
    expect(calls[0]?.text).toMatch(/ORDER BY imported_at DESC, id DESC/);
  });

  it('never references a phone number or recipient', async () => {
    const { calls, repository } = fakePool((text) => (text.startsWith('INSERT INTO price_imports') ? { rows: [{ id: '1' }] } : { rows: [] }));
    await repository.saveImport(input);
    await repository.listMarkets();
    await repository.listRates();
    await repository.listImports();
    await repository.listCountryMarkets();
    expect(calls.map((c) => c.text).join('\n')).not.toMatch(/phone|recipient/i);
  });
});
