import { NANO_PER_USD } from './metaCost';
import type { BedrockPriceRow } from './repositories/BedrockPriceRepository';

/** The only region priced in v1 (R-MOD-4): the intents service runs Bedrock in us-east-1. */
export const PRICING_REGION = 'us-east-1';

/** Usage of one model for one purpose on one UTC day (the read side of model_usage_events). */
export interface UsageGroup {
  /** YYYY-MM-DD (UTC). */
  day: string;
  modelId: string;
  purpose: string;
  /** Successful calls (status ok). */
  calls: number;
  /** Calls that failed (status error): not billed, reported separately. */
  failedCalls: number;
  /** Successful calls whose token counts are unknown: counted, never valued. */
  unknownCalls: number;
  /** Token sums over the successful calls with known counts only. */
  inputTokens: number;
  outputTokens: number;
}

export interface PricedUsage {
  day: string;
  modelId: string;
  purpose: string;
  calls: number;
  failedCalls: number;
  /** Token sums over the calls with known counts. */
  inputTokens: number;
  outputTokens: number;
  /** Total in nano-USD (1e-8); 0 when nothing could be valued. */
  nanoUsd: number;
  /** Calls whose cost is included in `nanoUsd`. */
  valuedCalls: number;
  /** Calls left unvalued because Bedrock reported no token counts. */
  unknownNoTokens: number;
  /** Calls left unvalued because no price is in force for the model/direction/day. */
  unknownNoPrice: number;
}

/**
 * Versioned token prices; the price in force on a day is the greatest effective_from <= day for the
 * model and direction (tie: highest import id). Only the priced region is considered.
 */
export class BedrockPriceBook {
  private readonly byKey = new Map<string, BedrockPriceRow[]>();

  constructor(rows: BedrockPriceRow[], region: string = PRICING_REGION) {
    const ordered = rows
      .filter((r) => r.region === region)
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.importId - b.importId);
    for (const row of ordered) {
      const key = BedrockPriceBook.key(row.modelId, row.direction);
      this.byKey.set(key, [...(this.byKey.get(key) ?? []), row]);
    }
  }

  private static key(modelId: string, direction: string): string {
    return `${modelId}\u0000${direction}`;
  }

  effectivePrice(modelId: string, direction: 'input' | 'output', day: string): BedrockPriceRow | null {
    const list = this.byKey.get(BedrockPriceBook.key(modelId, direction)) ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const row = list[i] as BedrockPriceRow;
      if (row.effectiveFrom <= day) return row;
    }
    return null;
  }
}

/** tokens x (USD per 1K) in nano-USD, rounded once per group (at most half a nano-USD of error). */
const tokensToNano = (tokens: number, usdPer1k: number): number =>
  Math.round((tokens * Math.round(usdPer1k * NANO_PER_USD)) / 1000);

/**
 * Values one group. A price is only required for a direction that actually has tokens (embeddings
 * have no output price and 0 output tokens). Missing price or missing token counts make the calls
 * `unknown`: counted, never valued, never 0.
 */
export function priceUsageGroup(group: UsageGroup, book: BedrockPriceBook): PricedUsage {
  const base = {
    day: group.day,
    modelId: group.modelId,
    purpose: group.purpose,
    calls: group.calls,
    failedCalls: group.failedCalls,
    inputTokens: group.inputTokens,
    outputTokens: group.outputTokens,
  };
  const withTokens = group.calls - group.unknownCalls;
  const unvalued = { nanoUsd: 0, valuedCalls: 0, unknownNoTokens: group.unknownCalls, unknownNoPrice: withTokens };
  if (withTokens <= 0) return { ...base, ...unvalued, unknownNoPrice: 0 };

  const input = book.effectivePrice(group.modelId, 'input', group.day);
  const output = book.effectivePrice(group.modelId, 'output', group.day);
  if ((group.inputTokens > 0 && !input) || (group.outputTokens > 0 && !output)) return { ...base, ...unvalued };

  return {
    ...base,
    nanoUsd:
      (input ? tokensToNano(group.inputTokens, input.usdPer1k) : 0) +
      (output ? tokensToNano(group.outputTokens, output.usdPer1k) : 0),
    valuedCalls: withTokens,
    unknownNoTokens: group.unknownCalls,
    unknownNoPrice: 0,
  };
}
