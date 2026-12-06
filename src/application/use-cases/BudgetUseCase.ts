import { budgetStatus } from '../../domain/budget';
import type { BudgetSettingsRepository } from '../../domain/repositories/BudgetSettingsRepository';
import { utcMonth } from '../monthWindow';
import type { CostsQuery } from './CostsUseCases';

/** Env defaults: used only while no ADMIN has saved a budget. */
export interface BudgetConfig {
  /** Null = no budget configured, the feature is off. */
  budgetUsd: number | null;
  warningPercent: number;
}

/** What the budget needs from the existing cost summary (Meta + model costs). */
export interface CostSummarySource {
  summary(query: CostsQuery): Promise<{ totalUsd: number; meta: { unknown: number }; models: { unknownCalls: number } }>;
}

/**
 * Monthly budget against the month-to-date cost summary. The month is the UTC calendar month, like
 * every other figure of the cost reads. Unknown costs are never valued, so the spend is then a
 * lower bound.
 */
export class BudgetUseCase {
  constructor(
    private readonly costs: CostSummarySource,
    private readonly defaults: BudgetConfig,
    private readonly now: () => Date,
    private readonly settings: Pick<BudgetSettingsRepository, 'latest'>,
  ) {}

  async execute() {
    // Read on every call: a change applies at once, with no restart and on every replica.
    const saved = await this.settings.latest();
    const { budgetUsd, warningPercent } = saved ?? this.defaults;
    const origin = {
      source: saved ? ('saved' as const) : ('default' as const),
      updatedBy: saved?.changedBy ?? null,
      updatedAt: saved?.changedAt ?? null,
    };
    if (budgetUsd === null) return { enabled: false as const, warningPercent, ...origin };
    const now = this.now();
    const window = utcMonth(now);
    const summary = await this.costs.summary({
      from: window.start.toISOString().slice(0, 10),
      to: now.toISOString().slice(0, 10),
    });
    const unknownMessages = summary.meta.unknown;
    const unknownModelCalls = summary.models.unknownCalls;
    return {
      enabled: true as const,
      currency: 'USD' as const,
      month: window.month,
      budgetUsd,
      warningPercent,
      ...origin,
      spentUsd: summary.totalUsd,
      ...budgetStatus({
        spentUsd: summary.totalUsd,
        budgetUsd,
        warningPercent,
        elapsedMs: now.getTime() - window.start.getTime(),
        monthMs: window.end.getTime() - window.start.getTime(),
      }),
      unknownMessages,
      unknownModelCalls,
      lowerBound: unknownMessages > 0 || unknownModelCalls > 0,
    };
  }
}
