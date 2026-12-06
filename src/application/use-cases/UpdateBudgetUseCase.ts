import type { BudgetSettings, BudgetSettingsRepository } from '../../domain/repositories/BudgetSettingsRepository';
import { logInfo } from '../../shared/logger';
import { ApplicationError } from '../errors/ApplicationError';

export const MAX_BUDGET_USD = 1_000_000;
const FIELDS = ['budgetUsd', 'warningPercent'];

const invalid = (message: string): ApplicationError => new ApplicationError(message, 400);
const hasAtMostTwoDecimals = (value: number): boolean => Math.round(value * 100) / 100 === value;
const isAmount = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max && hasAtMostTwoDecimals(value);

/** Both fields are always required, so a partial body can never silently keep or drop a value. */
function parse(body: unknown): { budgetUsd: number | null; warningPercent: number } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('body must be a JSON object');
  const unknown = Object.keys(body).filter((key) => !FIELDS.includes(key));
  if (unknown.length > 0) throw invalid(`unknown field: ${unknown.join(', ').slice(0, 80)}`);
  const { budgetUsd, warningPercent } = body as Record<string, unknown>;
  if (budgetUsd !== null && !isAmount(budgetUsd, 0.01, MAX_BUDGET_USD)) {
    throw invalid(`budgetUsd must be null (off) or a number from 0.01 to ${MAX_BUDGET_USD} with up to 2 decimals`);
  }
  if (!isAmount(warningPercent, 1, 100)) throw invalid('warningPercent must be a number from 1 to 100 with up to 2 decimals');
  return { budgetUsd, warningPercent };
}

/** Saves the monthly budget set by an ADMIN. Saving the values already in force adds nothing. */
export class UpdateBudgetUseCase {
  constructor(private readonly settings: BudgetSettingsRepository) {}

  async execute(input: { body: unknown; changedBy: string }): Promise<BudgetSettings> {
    const values = parse(input.body);
    const current = await this.settings.latest();
    if (current && current.budgetUsd === values.budgetUsd && current.warningPercent === values.warningPercent) {
      return current;
    }
    const saved = await this.settings.append({ ...values, changedBy: input.changedBy });
    logInfo('budget.updated', { budgetUsd: saved.budgetUsd, warningPercent: saved.warningPercent, actor: input.changedBy });
    return saved;
  }
}
