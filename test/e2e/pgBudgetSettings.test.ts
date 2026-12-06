import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgBudgetSettingsRepository } from '../../src/infrastructure/repositories/PgBudgetSettingsRepository';

/** Real-Postgres contract test of the budget settings. Skipped unless TEST_DATABASE_URL is set. */
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('cost_budget_settings on real Postgres', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());

  it('keeps every change and returns the newest, including a disabled budget', async () => {
    await pool.query('TRUNCATE cost_budget_settings');
    const repository = new PgBudgetSettingsRepository(pool);
    expect(await repository.latest()).toBeNull();
    await repository.append({ budgetUsd: 10.25, warningPercent: 80, changedBy: 'a' });
    await repository.append({ budgetUsd: null, warningPercent: 72.5, changedBy: 'b' });
    expect(await repository.latest()).toMatchObject({ budgetUsd: null, warningPercent: 72.5, changedBy: 'b' });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM cost_budget_settings');
    expect(rows).toEqual([{ n: 2 }]);
  });

  it('refuses a non-positive budget and an out-of-range percent', async () => {
    await expect(pool.query("INSERT INTO cost_budget_settings (budget_usd, warning_percent, changed_by) VALUES (0, 80, 'x')")).rejects.toThrow();
    await expect(pool.query("INSERT INTO cost_budget_settings (budget_usd, warning_percent, changed_by) VALUES (1, 101, 'x')")).rejects.toThrow();
  });
});
