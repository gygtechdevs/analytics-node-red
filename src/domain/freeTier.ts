/**
 * Meta's monthly free tier of non-template "service" messages, per business number. Since
 * 2026-10-01 service messages are billed after the first `limit` of each month; unused ones do not
 * roll over, and free-entry-point messages do not consume the tier.
 */

/** Non-failed messages of the month sharing number and pricing attributes (one message = one row). */
export interface ServiceGroup {
  /** Meta id of the business number; null for events that did not carry it. */
  numberId: string | null;
  category: string | null;
  pricingType: string | null;
  pricingSubtype: string | null;
  billable: boolean | null;
  messages: number;
}

export type FreeTierLevel = 'ok' | 'warning' | 'exhausted' | 'unknown';

export interface NumberUsage {
  numberId: string | null;
  freeUsed: number;
  /** Null for the unknown-number row: the limit is per number, so it cannot be applied. */
  limit: number | null;
  remaining: number | null;
  paid: number;
  /** Free-entry-point messages: free, and outside the tier. */
  entryPoint: number;
  /** Messages with no pricing at all: they may or may not be service messages. */
  unpriced: number;
  level: FreeTierLevel;
}

export interface FreeTierLimits {
  limit: number;
  warningPercent: number;
}

type Bucket = 'freeUsed' | 'paid' | 'entryPoint' | 'unpriced';

const normalize = (value: string | null): string | null => value?.trim().toLowerCase() || null;

/** Null = not a service message. Unrecognised free subtypes count against the tier (never under-warn). */
function bucketOf(group: ServiceGroup): Bucket | null {
  const category = normalize(group.category);
  if (category === null) return 'unpriced';
  if (category !== 'service') return null;
  const type = normalize(group.pricingType);
  if (type?.startsWith('free_entry') || normalize(group.pricingSubtype)?.startsWith('free_entry')) return 'entryPoint';
  if (type === 'regular') return 'paid';
  if (type?.startsWith('free') || group.billable === false) return 'freeUsed';
  return group.billable === true ? 'paid' : 'unpriced';
}

function withLevel(numberId: string | null, counts: Record<Bucket, number>, limits: FreeTierLimits): NumberUsage {
  if (numberId === null) return { numberId, ...counts, limit: null, remaining: null, level: 'unknown' };
  const { limit, warningPercent } = limits;
  // A billed service message means Meta already considers the tier spent, whatever was captured here.
  const exhausted = counts.paid > 0 || counts.freeUsed >= limit;
  const level = exhausted ? 'exhausted' : counts.freeUsed * 100 >= limit * warningPercent ? 'warning' : 'ok';
  return { numberId, ...counts, limit, remaining: exhausted ? 0 : limit - counts.freeUsed, level };
}

/** One row per business number, sorted by id, with the unknown-number row last. */
export function summarizeFreeTier(groups: ServiceGroup[], limits: FreeTierLimits): NumberUsage[] {
  const byNumber = new Map<string | null, Record<Bucket, number>>();
  for (const group of groups) {
    const bucket = bucketOf(group);
    if (bucket === null) continue;
    const counts = byNumber.get(group.numberId) ?? { freeUsed: 0, paid: 0, entryPoint: 0, unpriced: 0 };
    counts[bucket] += group.messages;
    byNumber.set(group.numberId, counts);
  }
  return [...byNumber.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map(([numberId, counts]) => withLevel(numberId, counts, limits));
}
