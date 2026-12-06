import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { NewStatusEvent } from '../../src/domain/statusMerge';
import { PgStatusEventRepository } from '../../src/infrastructure/repositories/PgStatusEventRepository';

const event = (wamid: string, overrides: Partial<NewStatusEvent> = {}): NewStatusEvent => ({
  sourceId: `evt-${wamid}`,
  wamid,
  status: 'sent',
  occurredAt: new Date('2026-11-05T10:00:00.000Z'),
  billedAt: new Date('2026-11-05T10:00:00.000Z'),
  errorCodes: ['131026'],
  pricingType: 'regular',
  pricingCategory: 'utility',
  pricingModel: 'PMP',
  billable: true,
  country: 'AR',
  businessNumberId: null,
  pricingSubtype: null,
  ...overrides,
});

/** Records the query; the SQL is exercised against a real Postgres in the gated contract test. */
const fakePool = (rows: Array<{ inserted: boolean }>) => {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const pool = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values });
      return { rows };
    },
  };
  return { calls, repository: new PgStatusEventRepository(pool as never) };
};

describe('PgStatusEventRepository.upsertMany', () => {
  it('issues one multi-row INSERT ... ON CONFLICT (wamid) DO UPDATE and counts created rows only', async () => {
    const { calls, repository } = fakePool([{ inserted: true }, { inserted: false }]);
    const created = await repository.upsertMany([event('w1'), event('w2', { status: 'read', pricingCategory: null })]);
    expect(created).toBe(1);
    expect(calls).toHaveLength(1);
    const sql = calls[0]?.text ?? '';
    expect(sql).toContain('INSERT INTO wa_status_events');
    expect(sql).toContain('ON CONFLICT (wamid) DO UPDATE');
    expect(sql).toContain('RETURNING (xmax = 0) AS inserted');
    expect(calls[0]?.values).toContain('w1');
    expect(calls[0]?.values).toContain('w2');
  });

  it('merges monotonically in SQL: higher rank wins, earliest timestamps, first pricing kept', async () => {
    const { calls, repository } = fakePool([{ inserted: true }]);
    await repository.upsertMany([event('w1')]);
    const sql = calls[0]?.text ?? '';
    expect(sql).toMatch(/status_rank = GREATEST\(wa_status_events\.status_rank, EXCLUDED\.status_rank\)/);
    expect(sql).toMatch(/first_status_at = LEAST\(/);
    expect(sql).toMatch(/billed_at = LEAST\(/);
    expect(sql).toMatch(/pricing_category = CASE WHEN/);
    expect(sql).toMatch(/error_codes = ARRAY\(/);
  });

  it('never sends a phone number or recipient to the database', async () => {
    const { calls, repository } = fakePool([{ inserted: true }]);
    await repository.upsertMany([event('w1')]);
    expect(calls[0]?.text).not.toMatch(/phone|recipient/i);
    expect(JSON.stringify(calls[0]?.values)).not.toMatch(/\d{9,}/);
  });

  it('does nothing for an empty batch', async () => {
    const { calls, repository } = fakePool([]);
    expect(await repository.upsertMany([])).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('migration 002_wa_status_events.sql', () => {
  const sql = readFileSync(resolve(__dirname, '../../migrations/002_wa_status_events.sql'), 'utf8');

  it('declares the status table keyed uniquely by wamid with the merge columns', () => {
    expect(sql).toContain('-- migrate:up');
    expect(sql).toMatch(/CREATE TABLE wa_status_events/);
    expect(sql).toMatch(/wamid\s+text\s+NOT NULL UNIQUE/);
    for (const column of [
      'first_source_id', 'latest_status', 'status_rank', 'first_status_at', 'billed_at',
      'pricing_type', 'pricing_category', 'pricing_model', 'billable', 'country', 'error_codes', 'updated_at',
    ]) {
      expect(sql, column).toContain(column);
    }
  });

  it('keeps billable and pricing nullable so missing pricing stays unknown, never zero', () => {
    expect(sql).toMatch(/billable\s+boolean,/);
    expect(sql).not.toMatch(/billable\s+boolean\s+NOT NULL/);
    expect(sql).not.toMatch(/DEFAULT\s+(0|false)/i);
  });
});
