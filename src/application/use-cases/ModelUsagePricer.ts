import { BedrockPriceBook, priceUsageGroup, type PricedUsage } from '../../domain/modelCost';
import type { BedrockPriceRepository } from '../../domain/repositories/BedrockPriceRepository';
import type { ModelUsageRepository, UsageRange } from '../../domain/repositories/ModelUsageRepository';

/** What the cost use cases need from model usage: priced day/model/purpose groups for a window. */
export interface ModelCostSource {
  priced(range: UsageRange): Promise<PricedUsage[]>;
}

/**
 * Reads usage aggregated by UTC day, model and purpose and values each group with the Bedrock price
 * in force on that day (price tables are append-only and versioned). Computed at read time: nothing
 * is stored, so a new effective_from changes only later days.
 */
export class ModelUsagePricer implements ModelCostSource {
  constructor(
    private readonly usage: Pick<ModelUsageRepository, 'aggregate'>,
    private readonly prices: BedrockPriceRepository,
  ) {}

  async priced(range: UsageRange): Promise<PricedUsage[]> {
    const [groups, rows] = await Promise.all([this.usage.aggregate(range), this.prices.listPrices()]);
    const book = new BedrockPriceBook(rows);
    return groups.map((group) => priceUsageGroup(group, book));
  }
}
