import type { Pool } from 'pg';
import type {
  BudgetSettings,
  BudgetSettingsRepository,
  NewBudgetSettings,
} from '../../domain/repositories/BudgetSettingsRepository';

interface Row {
  budget_usd: string | null;
  warning_percent: string;
  changed_by: string;
  changed_at: Date;
}

const COLUMNS = 'budget_usd, warning_percent, changed_by, changed_at';

const toSettings = (row: Row): BudgetSettings => ({
  budgetUsd: row.budget_usd === null ? null : Number(row.budget_usd),
  warningPercent: Number(row.warning_percent),
  changedBy: row.changed_by,
  changedAt: row.changed_at.toISOString(),
});

export class PgBudgetSettingsRepository implements BudgetSettingsRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async latest(): Promise<BudgetSettings | null> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM cost_budget_settings ORDER BY id DESC LIMIT 1`,
    );
    return rows[0] ? toSettings(rows[0]) : null;
  }

  async append(input: NewBudgetSettings): Promise<BudgetSettings> {
    const { rows } = await this.pool.query<Row>(
      `INSERT INTO cost_budget_settings (budget_usd, warning_percent, changed_by) VALUES ($1, $2, $3) RETURNING ${COLUMNS}`,
      [input.budgetUsd, input.warningPercent, input.changedBy],
    );
    return toSettings(rows[0] as Row);
  }
}
