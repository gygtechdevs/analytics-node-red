/** One stored price: USD per 1,000 tokens for a model, region and direction, from one version. */
export interface BedrockPriceRow {
  importId: number;
  modelId: string;
  region: string;
  direction: 'input' | 'output';
  usdPer1k: number;
  /** YYYY-MM-DD. */
  effectiveFrom: string;
}

/** Bedrock price tables (append-only, versioned). */
export interface BedrockPriceRepository {
  listPrices(): Promise<BedrockPriceRow[]>;
}
