import { describe, expect, it } from 'vitest';
import { BudgetUseCase } from '../../src/application/use-cases/BudgetUseCase';
import { loadEnv } from '../../src/infrastructure/config/env';
import { InMemoryBudgetSettingsRepository } from '../fakes/InMemoryBudgetSettingsRepository';

/** 2026-11 has 30 days; "now" is the end of day 10, so a third of the month elapsed. */
const NOW = new Date('2026-11-11T00:00:00.000Z');

const costs = (totalUsd: number, unknown = 0, unknownCalls = 0) => {
  const queries: unknown[] = [];
  return {
    queries,
    source: {
      summary: async (query: unknown) => {
        queries.push(query);
        return { totalUsd, meta: { unknown }, models: { unknownCalls } };
      },
    },
  };
};
const run = (totalUsd: number, budgetUsd: number | null = 100, now = NOW) =>
  new BudgetUseCase(costs(totalUsd).source, { budgetUsd, warningPercent: 80 }, () => now, new InMemoryBudgetSettingsRepository()).execute();

describe('BudgetUseCase', () => {
  it('is off without a budget and never computes costs', async () => {
    const spy = costs(5);
    const result = await new BudgetUseCase(spy.source, { budgetUsd: null, warningPercent: 80 }, () => NOW, new InMemoryBudgetSettingsRepository()).execute();
    expect(result).toEqual({ enabled: false, warningPercent: 80, source: 'default', updatedBy: null, updatedAt: null });
    expect(spy.queries).toEqual([]);
  });

  it('asks the existing cost summary for the month to date and projects linearly', async () => {
    const spy = costs(20);
    const result = await new BudgetUseCase(spy.source, { budgetUsd: 100, warningPercent: 80 }, () => NOW, new InMemoryBudgetSettingsRepository()).execute();
    expect(spy.queries).toEqual([{ from: '2026-11-01', to: '2026-11-11' }]);
    expect(result).toEqual({
      enabled: true, currency: 'USD', month: '2026-11', budgetUsd: 100, warningPercent: 80, spentUsd: 20,
      source: 'default', updatedBy: null, updatedAt: null,
      projectedUsd: 60, usedPercent: 20, projectedOver: false, level: 'ok',
      unknownMessages: 0, unknownModelCalls: 0, lowerBound: false,
    });
  });

  it.each([
    [34, 'projected_over', true],
    [80, 'warning', true],
    [100, 'warning', true],
    [100.01, 'exceeded', true],
  ])('spend %s of 100 -> %s', async (spent, level, projectedOver) => {
    expect(await run(spent)).toMatchObject({ level, projectedOver });
  });

  it('reaches 80% without being projected over late in the month', async () => {
    expect(await run(80, 100, new Date('2026-12-01T00:00:00Z'))).toMatchObject({ month: '2026-12' });
    expect(await run(80, 100, new Date('2026-11-30T23:59:59Z'))).toMatchObject({ level: 'warning', projectedOver: false });
  });

  it('does not extrapolate from less than one day', async () => {
    expect(await run(1, 100, new Date('2026-11-01T00:05:00Z'))).toMatchObject({ projectedUsd: 30, level: 'ok' });
  });

  it('marks the spend as a lower bound when some costs are unknown', async () => {
    const result = await new BudgetUseCase(costs(1, 3, 2).source, { budgetUsd: 100, warningPercent: 80 }, () => NOW, new InMemoryBudgetSettingsRepository()).execute();
    expect(result).toMatchObject({ lowerBound: true, unknownMessages: 3, unknownModelCalls: 2 });
  });
});

describe('cost alert env', () => {
  const base = { REDIS_URL: 'redis://x', INTERNAL_SECRET: 's', AUTH_JWT_SECRET: 'j' };

  it('has safe defaults, with the budget off', () => {
    expect(loadEnv(base)).toMatchObject({
      freeTier: { limit: 1000, warningPercent: 80, timeZone: 'America/Argentina/Buenos_Aires' },
      budget: { budgetUsd: null, warningPercent: 80 },
    });
    expect(loadEnv({ ...base, COSTS_MONTHLY_BUDGET_USD: '', META_FREE_SERVICE_LIMIT: '' }).budget.budgetUsd).toBeNull();
  });

  it('reads the overrides', () => {
    expect(loadEnv({
      ...base,
      META_FREE_SERVICE_LIMIT: '500',
      META_FREE_SERVICE_WARNING_PERCENT: '90',
      META_BILLING_TIMEZONE: 'UTC',
      COSTS_MONTHLY_BUDGET_USD: '25.5',
      COSTS_BUDGET_WARNING_PERCENT: '70',
    })).toMatchObject({
      freeTier: { limit: 500, warningPercent: 90, timeZone: 'UTC' },
      budget: { budgetUsd: 25.5, warningPercent: 70 },
    });
  });

  it.each([
    ['META_FREE_SERVICE_LIMIT', '0'],
    ['META_FREE_SERVICE_LIMIT', 'many'],
    ['META_FREE_SERVICE_WARNING_PERCENT', '101'],
    ['META_BILLING_TIMEZONE', 'Mars/Olympus'],
    ['COSTS_MONTHLY_BUDGET_USD', '-1'],
    ['COSTS_MONTHLY_BUDGET_USD', '0'],
    ['COSTS_BUDGET_WARNING_PERCENT', 'x'],
  ])('refuses %s=%s', (name, value) => {
    expect(() => loadEnv({ ...base, [name]: value })).toThrow(name);
  });
});
