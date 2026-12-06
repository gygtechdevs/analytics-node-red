const DAY_MS = 86_400_000;

export type BudgetLevel = 'ok' | 'projected_over' | 'warning' | 'exceeded';

export interface BudgetStatus {
  usedPercent: number;
  projectedUsd: number;
  projectedOver: boolean;
  /** The most severe condition that applies: exceeded > warning > projected_over > ok. */
  level: BudgetLevel;
}

const round = (value: number, factor: number): number => Math.round(value * factor) / factor;

/**
 * Linear end-of-month projection. Less than one elapsed day is treated as one day, so the first
 * messages of a month are not extrapolated into an absurd figure.
 */
export function budgetStatus(input: {
  spentUsd: number;
  budgetUsd: number;
  warningPercent: number;
  elapsedMs: number;
  monthMs: number;
}): BudgetStatus {
  const { spentUsd, budgetUsd, warningPercent, elapsedMs, monthMs } = input;
  const elapsed = Math.min(Math.max(elapsedMs, DAY_MS), monthMs);
  const projectedUsd = round((spentUsd * monthMs) / elapsed, 1e6);
  const usedPercent = round((spentUsd * 100) / budgetUsd, 100);
  const projectedOver = projectedUsd > budgetUsd;
  const level =
    spentUsd > budgetUsd
      ? 'exceeded'
      : spentUsd * 100 >= budgetUsd * warningPercent
        ? 'warning'
        : projectedOver
          ? 'projected_over'
          : 'ok';
  return { usedPercent, projectedUsd, projectedOver, level };
}
