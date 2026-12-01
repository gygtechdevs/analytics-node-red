import { describe, expect, it } from 'vitest';
import type { NewModelUsageEvent } from '../../src/domain/repositories/ModelUsageRepository';
import { PgBedrockPriceRepository } from '../../src/infrastructure/repositories/PgBedrockPriceRepository';
import { PgModelUsageRepository } from '../../src/infrastructure/repositories/PgModelUsageRepository';

const event = (sourceId: string, overrides: Partial<NewModelUsageEvent> = {}): NewModelUsageEvent => ({
  sourceId,
  occurredAt: new Date('2026-11-22T10:00:00.000Z'),
  modelId: 'amazon.nova-micro-v1:0',
  purpose: 'disambiguate',
  status: 'ok',
  inputTokens: 1000,
  outputTokens: 500,
  latencyMs: 120,
  ...overrides,
});

/** Records the query; the SQL itself is exercised by the gated real-Postgres contract test. */
const fakePool = (result: { rowCount?: number | null; rows?: unknown[] }) => {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const pool = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values });
      return result;
    },
  };
  return { calls, pool };
};
const range = { from: new Date('2026-11-01T00:00:00.000Z'), to: new Date('2026-12-01T00:00:00.000Z') };

describe('PgModelUsageRepository.insertMany', () => {
  it('issues one multi-row INSERT ... ON CONFLICT (source_id) DO NOTHING and returns the inserted count', async () => {
    const { calls, pool } = fakePool({ rowCount: 1 });
    const inserted = await new PgModelUsageRepository(pool as never).insertMany([event('a'), event('b', { inputTokens: null })]);
    expect(inserted).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('INSERT INTO model_usage_events');
    expect(calls[0]?.text).toContain('ON CONFLICT (source_id) DO NOTHING');
    expect(calls[0]?.values).toEqual([
      'a', new Date('2026-11-22T10:00:00.000Z'), 'amazon.nova-micro-v1:0', 'disambiguate', 'ok', 1000, 500, 120,
      'b', new Date('2026-11-22T10:00:00.000Z'), 'amazon.nova-micro-v1:0', 'disambiguate', 'ok', null, 500, 120,
    ]);
  });

  it('does not touch the database for an empty batch', async () => {
    const { calls, pool } = fakePool({ rowCount: 0 });
    expect(await new PgModelUsageRepository(pool as never).insertMany([])).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it('treats a missing rowCount as zero rows inserted', async () => {
    const { pool } = fakePool({ rowCount: null });
    expect(await new PgModelUsageRepository(pool as never).insertMany([event('a')])).toBe(0);
  });
});

describe('PgModelUsageRepository.aggregate', () => {
  it('groups by UTC day, model and purpose inside the half-open range, splitting ok/error/unknown tokens', async () => {
    const { calls, pool } = fakePool({ rows: [] });
    await new PgModelUsageRepository(pool as never).aggregate(range);
    const sql = calls[0]?.text ?? '';
    expect(sql).toContain('FROM model_usage_events');
    expect(sql).toMatch(/occurred_at >= \$1 AND occurred_at < \$2/);
    expect(sql).toMatch(/AT TIME ZONE 'UTC'/);
    expect(sql).toMatch(/GROUP BY 1, 2, 3/);
    expect(sql).toMatch(/status = 'ok'/);
    expect(sql).toMatch(/input_tokens IS NULL OR output_tokens IS NULL/);
    expect(calls[0]?.values).toEqual([range.from, range.to]);
  });

  it('maps rows to usage groups, converting bigint sums (strings) to numbers', async () => {
    const { pool } = fakePool({
      rows: [
        { day: '2026-11-22', model_id: 'amazon.nova-micro-v1:0', purpose: 'disambiguate', calls: 3, failed_calls: '1', unknown_calls: 1, input_tokens: '2000', output_tokens: '900' },
        { day: '2026-11-23', model_id: 'amazon.titan-embed-text-v2:0', purpose: 'classify', calls: '5', failed_calls: 0, unknown_calls: 0, input_tokens: '40', output_tokens: '0' },
      ],
    });
    expect(await new PgModelUsageRepository(pool as never).aggregate(range)).toEqual([
      { day: '2026-11-22', modelId: 'amazon.nova-micro-v1:0', purpose: 'disambiguate', calls: 3, failedCalls: 1, unknownCalls: 1, inputTokens: 2000, outputTokens: 900 },
      { day: '2026-11-23', modelId: 'amazon.titan-embed-text-v2:0', purpose: 'classify', calls: 5, failedCalls: 0, unknownCalls: 0, inputTokens: 40, outputTokens: 0 },
    ]);
  });

  it('never references message text, phone numbers or recipients', async () => {
    const { calls, pool } = fakePool({ rows: [] });
    await new PgModelUsageRepository(pool as never).aggregate(range);
    expect(calls[0]?.text).not.toMatch(/phone|recipient|text_content|prompt/i);
  });
});

describe('PgBedrockPriceRepository.listPrices', () => {
  it('reads every price version, with effective_from as text and numeric prices as numbers', async () => {
    const { calls, pool } = fakePool({
      rows: [
        { import_id: '4', model_id: 'amazon.nova-micro-v1:0', region: 'us-east-1', direction: 'input', usd_per_1k: '0.00003500', effective_from: '2026-11-01' },
        { import_id: '4', model_id: 'amazon.nova-micro-v1:0', region: 'us-east-1', direction: 'output', usd_per_1k: '0.00014000', effective_from: '2026-11-01' },
      ],
    });
    const prices = await new PgBedrockPriceRepository(pool as never).listPrices();
    expect(calls[0]?.text).toContain('FROM bedrock_prices');
    expect(calls[0]?.text).toMatch(/effective_from::text AS effective_from/);
    expect(prices).toEqual([
      { importId: 4, modelId: 'amazon.nova-micro-v1:0', region: 'us-east-1', direction: 'input', usdPer1k: 0.000035, effectiveFrom: '2026-11-01' },
      { importId: 4, modelId: 'amazon.nova-micro-v1:0', region: 'us-east-1', direction: 'output', usdPer1k: 0.00014, effectiveFrom: '2026-11-01' },
    ]);
  });
});
