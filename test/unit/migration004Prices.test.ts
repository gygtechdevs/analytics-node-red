import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadMigrations } from '../../src/infrastructure/db/migrator';

const MIGRATIONS_DIR = resolve(__dirname, '../../migrations');
const sql = readFileSync(resolve(MIGRATIONS_DIR, '004_prices.sql'), 'utf8');

/** country -> market pairs declared by the seed statements (`SELECT code, 'Market' FROM unnest(ARRAY[...])`). */
function seededCountryMarkets(): Array<{ country: string; market: string }> {
  const pairs: Array<{ country: string; market: string }> = [];
  for (const m of sql.matchAll(/SELECT code, '([^']+)' FROM unnest\(ARRAY\[([^\]]*)\]\) AS code/g)) {
    for (const code of (m[2] ?? '').matchAll(/'([^']+)'/g)) pairs.push({ country: code[1] ?? '', market: m[1] ?? '' });
  }
  return pairs;
}

describe('migration 004_prices.sql [R-MSG-3]', () => {
  it('is picked up by the migration runner (valid file name, up section)', () => {
    const migration = loadMigrations(MIGRATIONS_DIR).find((m) => m.name === '004_prices.sql');
    expect(migration?.sql).toContain('CREATE TABLE price_imports');
  });

  it('versions imports by (kind, file sha, effective_from) and stores USD only', () => {
    expect(sql).toMatch(/CREATE TABLE price_imports/);
    expect(sql).toMatch(/UNIQUE \(kind, file_sha256, effective_from\)/);
    expect(sql).toMatch(/effective_from\s+date\s+NOT NULL/);
    expect(sql).toMatch(/file_sha256\s+text\s+NOT NULL/);
    expect(sql).toMatch(/CHECK \(currency = 'USD'\)/);
  });

  it('stores one rate per (import, market, category) with numeric precision and an effective date', () => {
    expect(sql).toMatch(/CREATE TABLE wa_rates/);
    expect(sql).toMatch(/import_id\s+bigint\s+NOT NULL REFERENCES price_imports/);
    expect(sql).toMatch(/rate_usd\s+numeric\(14, 8\)\s+NOT NULL CHECK \(rate_usd >= 0\)/);
    expect(sql).toMatch(/PRIMARY KEY \(import_id, market, category\)/);
    expect(sql).toMatch(/category\s+text\s+NOT NULL CHECK \(category IN \('marketing', 'utility', 'authentication', 'authentication_international', 'service'\)\)/);
    expect(sql).toMatch(/CREATE INDEX wa_rates_lookup_idx ON wa_rates \(category, market, effective_from\)/);
  });

  it('is append-only: UPDATE and DELETE on price tables are rejected by trigger', () => {
    expect(sql).toMatch(/CREATE FUNCTION prices_append_only\(\)/);
    expect(sql).toMatch(/RAISE EXCEPTION/);
    expect(sql).toMatch(/CREATE TRIGGER price_imports_append_only BEFORE UPDATE OR DELETE ON price_imports/);
    expect(sql).toMatch(/CREATE TRIGGER wa_rates_append_only BEFORE UPDATE OR DELETE ON wa_rates/);
  });

  it('never hardcodes a price: no rows are inserted into the rate tables', () => {
    expect(sql).not.toMatch(/INSERT INTO (wa_rates|price_imports)/i);
  });
});

describe('country_market seed [R-MSG-6]', () => {
  const seeded = seededCountryMarkets();
  const marketOf = (country: string): string | undefined => seeded.find((p) => p.country === country)?.market;

  it('declares country_market keyed by ISO-3166 alpha-2', () => {
    expect(sql).toMatch(/CREATE TABLE country_market/);
    expect(sql).toMatch(/country\s+char\(2\)\s+PRIMARY KEY/);
    expect(sql).toMatch(/market\s+text\s+NOT NULL/);
  });

  it('maps standalone markets and regions to the Meta market names', () => {
    expect(marketOf('AR')).toBe('Argentina');
    expect(marketOf('BR')).toBe('Brazil');
    expect(marketOf('MX')).toBe('Mexico');
    expect(marketOf('ES')).toBe('Spain');
    expect(marketOf('US')).toBe('North America');
    expect(marketOf('CA')).toBe('North America');
    expect(marketOf('UY')).toBe('Rest of Latin America');
    expect(marketOf('KE')).toBe('Rest of Africa');
    expect(marketOf('PL')).toBe('Rest of Central & Eastern Europe');
  });

  it('keeps Argentina standalone (not a Latin America region member)', () => {
    expect(seeded.filter((p) => p.market === 'Argentina').map((p) => p.country)).toEqual(['AR']);
  });

  it('maps each country at most once (a duplicate would violate the primary key at deploy)', () => {
    const codes = seeded.map((p) => p.country);
    expect(codes.length).toBeGreaterThan(100);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('only seeds well-formed ISO-2 codes', () => {
    for (const { country } of seeded) expect(country).toMatch(/^[A-Z]{2}$/);
  });

  it('leaves unmapped countries out so they fall back to the Other market at read time', () => {
    expect(marketOf('ZZ')).toBeUndefined();
    expect(seeded.some((p) => p.market === 'Other')).toBe(false);
  });
});
