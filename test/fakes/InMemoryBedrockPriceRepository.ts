import type { BedrockPriceRepository, BedrockPriceRow } from '../../src/domain/repositories/BedrockPriceRepository';

/** The verified seed of migration 005 (us-east-1, on-demand, USD per 1K tokens, effective 2026-11-01). */
export const SEED_BEDROCK_PRICES: BedrockPriceRow[] = [
  { importId: 1, modelId: 'amazon.nova-micro-v1:0', region: 'us-east-1', direction: 'input', usdPer1k: 0.000035, effectiveFrom: '2026-11-01' },
  { importId: 1, modelId: 'amazon.nova-micro-v1:0', region: 'us-east-1', direction: 'output', usdPer1k: 0.00014, effectiveFrom: '2026-11-01' },
  { importId: 1, modelId: 'amazon.titan-embed-text-v2:0', region: 'us-east-1', direction: 'input', usdPer1k: 0.00002, effectiveFrom: '2026-11-01' },
];

export class InMemoryBedrockPriceRepository implements BedrockPriceRepository {
  constructor(readonly prices: BedrockPriceRow[] = SEED_BEDROCK_PRICES) {}

  async listPrices(): Promise<BedrockPriceRow[]> {
    return [...this.prices];
  }
}
