import type {
  BudgetSettings,
  BudgetSettingsRepository,
  NewBudgetSettings,
} from '../../src/domain/repositories/BudgetSettingsRepository';

/** Append-only like the table: the last entry is the one in force. */
export class InMemoryBudgetSettingsRepository implements BudgetSettingsRepository {
  readonly history: BudgetSettings[] = [];

  async latest(): Promise<BudgetSettings | null> {
    return this.history.at(-1) ?? null;
  }

  async append(input: NewBudgetSettings): Promise<BudgetSettings> {
    const saved = { ...input, changedAt: new Date(Date.UTC(2026, 10, 22, 10, 0, this.history.length)).toISOString() };
    this.history.push(saved);
    return saved;
  }
}
