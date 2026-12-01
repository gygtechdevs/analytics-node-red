import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CostsUseCases } from '../../src/application/use-cases/CostsUseCases';
import { ModelUsagePricer } from '../../src/application/use-cases/ModelUsagePricer';
import { StatusHandler } from '../../src/application/handlers/StatusHandler';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgBedrockPriceRepository } from '../../src/infrastructure/repositories/PgBedrockPriceRepository';
import { PgMetaCostRepository } from '../../src/infrastructure/repositories/PgMetaCostRepository';
import { PgModelUsageRepository } from '../../src/infrastructure/repositories/PgModelUsageRepository';
import { PgRateCardRepository } from '../../src/infrastructure/repositories/PgRateCardRepository';
import { PgStatusEventRepository } from '../../src/infrastructure/repositories/PgStatusEventRepository';

/**
 * Real-Postgres contract test for the price tables and the cost aggregation. Skipped unless
 * TEST_DATABASE_URL points at a disposable database (CI provides one); `npm test` stays fake-only.
 * Rates below are TEST-ONLY placeholders.
 */
const url = process.env.TEST_DATABASE_URL;

const statusEvent = (sourceId: string, wamid: string, payload: Record<string, unknown>) => ({
  type: 'message.status' as const,
  schemaVersion: 1,
  sourceId,
  payload: { wamid, errorCodes: [], status: 'sent', timestamp: '2026-11-05T10:00:00.000Z', ...payload },
});

describe.skipIf(!url)('price tables and Meta costs on real Postgres [R-MSG-3,4,5,7]', () => {
  let pool: Pool;
  let rates: PgRateCardRepository;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
    rates = new PgRateCardRepository(pool);
  });
  afterAll(async () => pool.end());

  const reset = async () => {
    await pool.query('TRUNCATE wa_rates, price_imports, wa_status_events RESTART IDENTITY CASCADE');
  };
  const save = (sha: string, effectiveFrom: string, rate: number) =>
    rates.saveImport({
      filename: 'test.csv',
      sha256: sha,
      currency: 'USD',
      effectiveFrom,
      importedBy: 'it',
      rates: [{ market: 'Argentina', category: 'utility', rateUsd: rate }],
    });

  it('seeds Argentina as its own market and known regions', async () => {
    const map = await rates.listCountryMarkets();
    expect(map.get('AR')).toBe('Argentina');
    expect(map.get('US')).toBe('North America');
    expect(await rates.listMarkets()).toContain('Rest of Latin America');
  });

  // Must stay BEFORE the first reset(): TRUNCATE ... price_imports CASCADE also empties bedrock_prices.
  it('seeds the verified Bedrock prices (migration 005) and keeps them append-only [R-MOD-5]', async () => {
    const prices = await new PgBedrockPriceRepository(pool).listPrices();
    const key = (p: { modelId: string; direction: string }) => `${p.modelId}/${p.direction}`;
    expect(Object.fromEntries(prices.map((p) => [key(p), [p.usdPer1k, p.region, p.effectiveFrom]]))).toEqual({
      'amazon.nova-micro-v1:0/input': [0.000035, 'us-east-1', '2026-11-01'],
      'amazon.nova-micro-v1:0/output': [0.00014, 'us-east-1', '2026-11-01'],
      'amazon.titan-embed-text-v2:0/input': [0.00002, 'us-east-1', '2026-11-01'],
    });
    await expect(pool.query('UPDATE bedrock_prices SET usd_per_1k = 1')).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM bedrock_prices')).rejects.toThrow(/append-only/);
  });

  it('stores an import once per (sha, effective_from) and is append-only', async () => {
    await reset();
    expect(await save('a'.repeat(64), '2026-10-01', 0.02)).toEqual({ status: 'created', importId: 1 });
    expect(await save('a'.repeat(64), '2026-10-01', 0.02)).toEqual({ status: 'duplicate' });
    expect(await rates.listRates()).toHaveLength(1);
    await expect(pool.query('UPDATE wa_rates SET rate_usd = 1')).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM price_imports')).rejects.toThrow(/append-only/);
  });

  it('values messages with the rate in force on their day and keeps unpriced ones unknown', async () => {
    await reset();
    await save('a'.repeat(64), '2026-10-01', 0.02);
    await save('b'.repeat(64), '2026-12-01', 0.03);
    const handler = new StatusHandler(new PgStatusEventRepository(pool), () => new Date('2026-12-10T00:00:00Z'));
    const pricing = { type: 'regular', category: 'utility', pricingModel: 'PMP', billable: true };
    await handler.handle([
      statusEvent('s1', 'w1', { pricing, country: 'AR', timestamp: '2026-11-30T10:00:00.000Z' }),
      statusEvent('s2', 'w2', { pricing, country: 'AR', timestamp: '2026-12-02T10:00:00.000Z' }),
      statusEvent('s3', 'w3', { pricing: null, country: null, timestamp: '2026-12-02T11:00:00.000Z' }),
    ]);
    const costs = new CostsUseCases(
      new PgMetaCostRepository(pool),
      rates,
      new ModelUsagePricer(new PgModelUsageRepository(pool), new PgBedrockPriceRepository(pool)),
      () => new Date('2026-12-10T00:00:00Z'),
    );
    const daily = await costs.daily({ from: '2026-11-30', to: '2026-12-02' });
    expect(daily.map((d) => [d.date, d.metaUsd, d.unknown])).toEqual([
      ['2026-11-30', 0.02, 0],
      ['2026-12-01', 0, 0],
      ['2026-12-02', 0.03, 1],
    ]);
  });

  it('stores model usage idempotently and costs it at read time; no price means unknown [R-MOD-6, S-MOD-5,8]', async () => {
    await reset();
    await pool.query('TRUNCATE model_usage_events RESTART IDENTITY');
    const header = await pool.query<{ id: string }>(
      `INSERT INTO price_imports (kind, source, file_sha256, filename, currency, effective_from, imported_by, row_count)
       VALUES ('bedrock', 'seed', $1, 'test', 'USD', '2026-11-01', 'it', 2) RETURNING id`,
      ['c'.repeat(64)],
    );
    await pool.query(
      `INSERT INTO bedrock_prices (import_id, model_id, region, direction, usd_per_1k, effective_from)
       VALUES ($1, 'amazon.nova-micro-v1:0', 'us-east-1', 'input', 0.000035, '2026-11-01'),
              ($1, 'amazon.nova-micro-v1:0', 'us-east-1', 'output', 0.00014, '2026-11-01')`,
      [header.rows[0]?.id],
    );
    const usage = new PgModelUsageRepository(pool);
    const at = new Date('2026-11-10T10:00:00.000Z');
    const base = { occurredAt: at, purpose: 'disambiguate', status: 'ok' as const, latencyMs: 90 };
    const events = [
      { ...base, sourceId: 'u1', modelId: 'amazon.nova-micro-v1:0', inputTokens: 1000, outputTokens: 500 },
      { ...base, sourceId: 'u2', modelId: 'amazon.nova-micro-v1:0', inputTokens: null, outputTokens: null },
      { ...base, sourceId: 'u3', modelId: 'amazon.nova-lite-v1:0', inputTokens: 10, outputTokens: 5 },
      { ...base, sourceId: 'u4', modelId: 'amazon.nova-micro-v1:0', status: 'error' as const, inputTokens: null, outputTokens: null },
    ];
    expect(await usage.insertMany(events)).toBe(4);
    expect(await usage.insertMany(events)).toBe(0); // replay: idempotent by source_id
    const costs = new CostsUseCases(
      new PgMetaCostRepository(pool),
      rates,
      new ModelUsagePricer(usage, new PgBedrockPriceRepository(pool)),
      () => new Date('2026-11-22T00:00:00Z'),
    );
    const out = await costs.byModel({ from: '2026-11-01', to: '2026-11-30' });
    expect(out.usageRecorded).toBe(true);
    expect(out.models.find((m) => m.modelId === 'amazon.nova-micro-v1:0')).toMatchObject({
      calls: 2, failedCalls: 1, unknownCalls: 1, inputTokens: 1000, outputTokens: 500, usd: 0.000105,
    });
    expect(out.models.find((m) => m.modelId === 'amazon.nova-lite-v1:0')).toMatchObject({ usd: null, unknownCalls: 1 });
  });
});
