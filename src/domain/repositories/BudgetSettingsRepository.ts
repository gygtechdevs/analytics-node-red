export interface NewBudgetSettings {
  /** Null = the budget was turned off. */
  budgetUsd: number | null;
  warningPercent: number;
  /** JWT subject of the admin who made the change. */
  changedBy: string;
}

export interface BudgetSettings extends NewBudgetSettings {
  /** ISO-8601 instant. */
  changedAt: string;
}

/** Append-only history of the monthly budget; the newest entry is in force. */
export interface BudgetSettingsRepository {
  /** Null = nothing was ever saved (the env defaults apply). */
  latest(): Promise<BudgetSettings | null>;
  append(input: NewBudgetSettings): Promise<BudgetSettings>;
}
