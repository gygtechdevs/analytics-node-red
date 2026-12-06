import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BudgetUseCase } from '../../src/application/use-cases/BudgetUseCase';
import { UpdateBudgetUseCase } from '../../src/application/use-cases/UpdateBudgetUseCase';
import { PgBudgetSettingsRepository } from '../../src/infrastructure/repositories/PgBudgetSettingsRepository';
import { InMemoryBudgetSettingsRepository } from '../fakes/InMemoryBudgetSettingsRepository';

const NOW = new Date('2026-11-11T00:00:00.000Z');
const costs = { summary: async () => ({ totalUsd: 20, meta: { unknown: 0 }, models: { unknownCalls: 0 } }) };

const setup = (budgetUsd: number | null = 100) => {
  const settings = new InMemoryBudgetSettingsRepository();
  const defaults = { budgetUsd, warningPercent: 80 };
  return {
    settings,
    read: new BudgetUseCase(costs, defaults, () => NOW, settings),
    update: new UpdateBudgetUseCase(settings),
  };
};

describe('saved budget settings', () => {
  it('uses the env defaults only while nothing was saved', async () => {
    const { read } = setup();
    expect(await read.execute()).toMatchObject({
      enabled: true, budgetUsd: 100, warningPercent: 80, source: 'default', updatedAt: null, updatedBy: null,
    });
  });

  it('applies a saved budget on the next read, without a restart, and records who and when', async () => {
    const { read, update, settings } = setup();
    await update.execute({ body: { budgetUsd: 250.5, warningPercent: 70 }, changedBy: 'admin-1' });
    expect(await read.execute()).toMatchObject({
      enabled: true, budgetUsd: 250.5, warningPercent: 70, source: 'saved',
      updatedBy: 'admin-1', updatedAt: '2026-11-22T10:00:00.000Z',
    });
    expect(settings.history).toHaveLength(1);
  });

  it('lets an ADMIN turn the budget off, overriding the env default', async () => {
    const { read, update } = setup();
    await update.execute({ body: { budgetUsd: null, warningPercent: 80 }, changedBy: 'admin-1' });
    expect(await read.execute()).toEqual({
      enabled: false, warningPercent: 80, source: 'saved', updatedBy: 'admin-1', updatedAt: '2026-11-22T10:00:00.000Z',
    });
  });

  it('turns a budget on when the env has none', async () => {
    const { read, update } = setup(null);
    expect(await read.execute()).toEqual({ enabled: false, warningPercent: 80, source: 'default', updatedBy: null, updatedAt: null });
    await update.execute({ body: { budgetUsd: 10, warningPercent: 90 }, changedBy: 'admin-1' });
    expect(await read.execute()).toMatchObject({ enabled: true, budgetUsd: 10, level: 'exceeded' });
  });

  it('keeps the history and adds nothing when the values did not change', async () => {
    const { update, settings } = setup();
    const first = await update.execute({ body: { budgetUsd: 10, warningPercent: 80 }, changedBy: 'a' });
    expect(await update.execute({ body: { budgetUsd: 10, warningPercent: 80 }, changedBy: 'b' })).toEqual(first);
    await update.execute({ body: { budgetUsd: 20, warningPercent: 80 }, changedBy: 'b' });
    expect(settings.history.map((s) => [s.budgetUsd, s.changedBy])).toEqual([[10, 'a'], [20, 'b']]);
  });

  it.each([
    ['body', null],
    ['body', []],
    ['body', 'x'],
    ['budgetUsd', { warningPercent: 80 }],
    ['budgetUsd', { budgetUsd: '10', warningPercent: 80 }],
    ['budgetUsd', { budgetUsd: 0, warningPercent: 80 }],
    ['budgetUsd', { budgetUsd: -1, warningPercent: 80 }],
    ['budgetUsd', { budgetUsd: 10.001, warningPercent: 80 }],
    ['budgetUsd', { budgetUsd: 1_000_001, warningPercent: 80 }],
    ['budgetUsd', { budgetUsd: Number.NaN, warningPercent: 80 }],
    ['warningPercent', { budgetUsd: 10 }],
    ['warningPercent', { budgetUsd: 10, warningPercent: 0 }],
    ['warningPercent', { budgetUsd: 10, warningPercent: 101 }],
    ['warningPercent', { budgetUsd: 10, warningPercent: '80' }],
    ['unknown field', { budgetUsd: 10, warningPercent: 80, extra: 1 }],
  ])('rejects an invalid %s with a 400 and stores nothing (%j)', async (field, body) => {
    const { update, settings } = setup();
    await expect(update.execute({ body, changedBy: 'a' })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining(field),
    });
    expect(settings.history).toHaveLength(0);
  });
});

describe('PgBudgetSettingsRepository', () => {
  it('appends and reads the newest row, converting numerics', async () => {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    const row = { budget_usd: '250.50', warning_percent: '70.00', changed_by: 'a', changed_at: new Date('2026-11-22T10:00:00Z') };
    const repository = new PgBudgetSettingsRepository({
      query: async (text: string, values?: unknown[]) => (calls.push({ text, ...(values ? { values } : {}) }), { rows: [row] }),
    } as never);
    const expected = { budgetUsd: 250.5, warningPercent: 70, changedBy: 'a', changedAt: '2026-11-22T10:00:00.000Z' };
    expect(await repository.latest()).toEqual(expected);
    expect(calls[0]?.text).toMatch(/FROM cost_budget_settings\s+ORDER BY id DESC\s+LIMIT 1/);
    expect(await repository.append({ budgetUsd: 250.5, warningPercent: 70, changedBy: 'a' })).toEqual(expected);
    expect(calls[1]?.text).toContain('INSERT INTO cost_budget_settings');
    expect(calls[1]?.values).toEqual([250.5, 70, 'a']);
  });

  it('migration 007 is forward only: an append-only table where a null budget means off', () => {
    const sql = readFileSync(resolve(__dirname, '../../migrations/007_cost_budget_settings.sql'), 'utf8');
    expect(sql).toContain('-- migrate:up');
    expect(sql).toMatch(/CREATE TABLE cost_budget_settings/);
    expect(sql).toMatch(/changed_by\s+text\s+NOT NULL/);
    expect(sql).toMatch(/changed_at\s+timestamptz\s+NOT NULL DEFAULT now\(\)/);
    expect(sql).not.toMatch(/budget_usd\s+numeric\(12,2\)\s+NOT NULL|DROP|DELETE/);
  });
});
