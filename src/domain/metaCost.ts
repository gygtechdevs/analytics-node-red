import type { RateRow } from './repositories/RateCardRepository';
import { RATE_CATEGORIES } from './rateCard';

/** Meta's catch-all market for destinations that have no market of their own. */
export const OTHER_MARKET = 'Other';
/** Market label of a message whose destination country could not be determined (never guessed). */
export const UNKNOWN_MARKET = 'unknown';
export const UNKNOWN_CATEGORY = 'unknown';

/**
 * Utility/authentication are tiered by monthly volume at Meta; v1 prices them at the list rate, an
 * upper bound, so their figures are estimates [R-MSG-9].
 */
const ESTIMATE_CATEGORIES: ReadonlySet<string> = new Set(['utility', 'authentication', 'authentication_international']);
const RATE_CATEGORY_SET: ReadonlySet<string> = new Set(RATE_CATEGORIES);

/** Money is summed as integer nano-USD (1e-8, the rate precision) so sums never drift. */
export const NANO_PER_USD = 1e8;
export const toUsd = (nanoUsd: number): number => Math.round((nanoUsd / NANO_PER_USD) * 1e6) / 1e6;

/** Messages sharing the same priced attributes, aggregated by UTC day (the read side of wa_status_events). */
export interface CostGroup {
  /** YYYY-MM-DD (UTC) of the pricing timestamp, else of the first status. */
  day: string;
  /** ISO-3166 alpha-2, or null when unknown. */
  country: string | null;
  category: string | null;
  pricingType: string | null;
  billable: boolean | null;
  messages: number;
}

export type UnknownReason = 'no_pricing' | 'no_market' | 'no_rate';

export interface PricedGroup {
  day: string;
  country: string | null;
  market: string;
  category: string;
  messages: number;
  /** billable: valued at a rate; free: known cost of 0; unknown: no value, never 0. */
  status: 'billable' | 'free' | 'unknown';
  reason: UnknownReason | null;
  /** Total for the group in nano-USD; 0 for free and unknown groups. */
  nanoUsd: number;
  /** True when the value is a list-rate upper bound. */
  estimate: boolean;
}

/** Versioned rates; the rate in force on a day is the greatest effective_from <= day (tie: highest import id). */
export class RateBook {
  private readonly byKey = new Map<string, RateRow[]>();

  constructor(rates: RateRow[]) {
    const ordered = [...rates].sort(
      (a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.importId - b.importId,
    );
    for (const rate of ordered) {
      const key = RateBook.key(rate.category, rate.market);
      const list = this.byKey.get(key) ?? [];
      list.push(rate);
      this.byKey.set(key, list);
    }
  }

  private static key(category: string, market: string): string {
    return `${category}\u0000${market}`;
  }

  effectiveRate(category: string, market: string, day: string): RateRow | null {
    const list = this.byKey.get(RateBook.key(category, market)) ?? [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const rate = list[i] as RateRow;
      if (rate.effectiveFrom <= day) return rate;
    }
    return null;
  }
}

const normalizeCategory = (category: string | null): string | null =>
  category === null ? null : category.trim().toLowerCase().replace(/[-\s]+/g, '_') || null;

/**
 * regular -> billable; free_* -> free; otherwise the billable flag; nothing at all -> unknown
 * (the design's rule: a missing pricing object is never valued as 0).
 */
function billing(group: CostGroup): 'billable' | 'free' | 'unknown' {
  const type = group.pricingType?.trim().toLowerCase() ?? null;
  if (type === 'regular') return 'billable';
  if (type !== null && type.startsWith('free')) return 'free';
  if (group.billable === true) return 'billable';
  if (group.billable === false) return 'free';
  return 'unknown';
}

export function priceGroup(group: CostGroup, rates: RateBook, countryMarkets: ReadonlyMap<string, string>): PricedGroup {
  const category = normalizeCategory(group.category);
  const base = {
    day: group.day,
    country: group.country,
    category: category ?? UNKNOWN_CATEGORY,
    messages: group.messages,
    nanoUsd: 0,
    estimate: false,
  };
  const market = group.country === null ? UNKNOWN_MARKET : (countryMarkets.get(group.country) ?? OTHER_MARKET);
  const unknown = (reason: UnknownReason): PricedGroup => ({ ...base, market, status: 'unknown', reason });

  const kind = billing(group);
  if (kind === 'free') return { ...base, market, status: 'free', reason: null };
  if (kind === 'unknown' || category === null) return unknown('no_pricing');
  if (group.country === null) return unknown('no_market');
  if (!RATE_CATEGORY_SET.has(category)) return unknown('no_rate');

  const rate = rates.effectiveRate(category, market, group.day);
  if (!rate) return unknown('no_rate');
  return {
    ...base,
    market,
    status: 'billable',
    reason: null,
    nanoUsd: group.messages * Math.round(rate.rateUsd * NANO_PER_USD),
    estimate: ESTIMATE_CATEGORIES.has(category),
  };
}
