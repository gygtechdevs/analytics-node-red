import { BudgetUseCase } from '../../src/application/use-cases/BudgetUseCase';
import { FreeTierUseCase } from '../../src/application/use-cases/FreeTierUseCase';
import { UpdateBudgetUseCase } from '../../src/application/use-cases/UpdateBudgetUseCase';
import { HandoffUseCases } from '../../src/application/use-cases/HandoffUseCases';
import { InMemoryHandoffRepository } from '../fakes/InMemoryHandoffRepository';
import { MediosUseCases } from '../../src/application/use-cases/MediosUseCases';
import { InMemoryMedioRepository } from '../fakes/InMemoryMedioRepository';
import { InMemoryBudgetSettingsRepository } from '../fakes/InMemoryBudgetSettingsRepository';
import { CostsUseCases } from '../../src/application/use-cases/CostsUseCases';
import { ImportRateCardUseCase } from '../../src/application/use-cases/ImportRateCardUseCase';
import type { CostGroup } from '../../src/domain/metaCost';
import { parseRateCardFile } from '../../src/infrastructure/ratecards/parseRateCardFile';
import { ModelUsagePricer } from '../../src/application/use-cases/ModelUsagePricer';
import type { BedrockPriceRow } from '../../src/domain/repositories/BedrockPriceRepository';
import type { NewModelUsageEvent } from '../../src/domain/repositories/ModelUsageRepository';
import { InMemoryBedrockPriceRepository } from '../fakes/InMemoryBedrockPriceRepository';
import { InMemoryModelUsageRepository } from '../fakes/InMemoryModelUsageRepository';
import { InMemoryMetaCostRepository } from '../fakes/InMemoryMetaCostRepository';
import { InMemoryRateCardRepository } from '../fakes/InMemoryRateCardRepository';

export const TEST_COUNTRY_MARKETS = { AR: 'Argentina', BR: 'Brazil', CL: 'Chile', US: 'North America' };
export const TEST_NOW = new Date('2026-11-22T10:00:00.000Z');

/**
 * Price and cost dependencies of createApp, backed by in-memory fakes (real parser, fake storage).
 * `deps` is meant to be spread into createApp's options.
 */
export function priceDeps(
  groups: CostGroup[] = [],
  repository = new InMemoryRateCardRepository(TEST_COUNTRY_MARKETS),
  model: { events?: NewModelUsageEvent[]; prices?: BedrockPriceRow[] } = {},
) {
  const usage = new InMemoryModelUsageRepository();
  void usage.insertMany(model.events ?? []);
  const costs = new CostsUseCases(
    new InMemoryMetaCostRepository(groups),
    repository,
    new ModelUsagePricer(usage, new InMemoryBedrockPriceRepository(model.prices)),
    () => TEST_NOW,
  );
  const budgetSettings = new InMemoryBudgetSettingsRepository();
  return {
    repository,
    usage,
    deps: {
      rateCards: { importer: new ImportRateCardUseCase(repository, parseRateCardFile), imports: repository },
      costs,
      medios: new MediosUseCases(new InMemoryMedioRepository()),
      handoffs: new HandoffUseCases(new InMemoryHandoffRepository(), () => TEST_NOW),
      freeTier: new FreeTierUseCase(
        { aggregate: async () => [] },
        { limit: 1000, warningPercent: 80, timeZone: 'America/Argentina/Buenos_Aires' },
        () => TEST_NOW,
      ),
      budget: new BudgetUseCase(costs, { budgetUsd: null, warningPercent: 80 }, () => TEST_NOW, budgetSettings),
      updateBudget: new UpdateBudgetUseCase(budgetSettings),
    },
  };
}
