/**
 * One WhatsApp delivery status. Privacy: only the wamid, status, pricing, our own business number id
 * and the country derived by the gateway. The recipient number never reaches this service.
 */
export interface NewStatusEvent {
  /** Envelope eventId (or stream entry id) of the earliest event merged into this row. */
  sourceId: string;
  wamid: string;
  status: string;
  /** Instant of the earliest status seen for this wamid. */
  occurredAt: Date;
  /** Instant of the earliest status that carried pricing; null while no pricing was seen. */
  billedAt: Date | null;
  errorCodes: string[];
  pricingType: string | null;
  pricingCategory: string | null;
  pricingModel: string | null;
  /** Null = unknown (never read as "free"). */
  billable: boolean | null;
  country: string | null;
  /** Meta id of our business number that sent the message; null = unknown. */
  businessNumberId: string | null;
  /** Meta pricing subtype (e.g. free_tier); part of the pricing block. */
  pricingSubtype: string | null;
}

/** failed is terminal; unknown statuses rank 0 so they never overwrite a known one. */
const RANKS: Record<string, number> = { sent: 1, delivered: 2, read: 3, failed: 4 };

export const statusRank = (status: string): number => RANKS[status] ?? 0;

const earliest = (a: Date, b: Date): Date => (b < a ? b : a);

/**
 * Monotonic merge of two statuses of the same wamid. Order-independent (commutative and
 * associative apart from an exact-timestamp tie between two different pricing blocks, where the
 * first argument wins, as the SQL upsert keeps the stored row) and idempotent, so redeliveries
 * and replays are safe.
 */
export function mergeStatus(a: NewStatusEvent, b: NewStatusEvent): NewStatusEvent {
  const higher = statusRank(b.status) > statusRank(a.status) ? b : a;
  const earlier = b.occurredAt < a.occurredAt ? b : a;
  const pricingFrom = pickPricingSource(a, b);
  return {
    sourceId: earlier.sourceId,
    wamid: a.wamid,
    status: higher.status,
    occurredAt: earliest(a.occurredAt, b.occurredAt),
    billedAt: a.billedAt && b.billedAt ? earliest(a.billedAt, b.billedAt) : (a.billedAt ?? b.billedAt),
    errorCodes: [...new Set([...a.errorCodes, ...b.errorCodes])].sort(),
    pricingType: pricingFrom.pricingType,
    pricingCategory: pricingFrom.pricingCategory,
    pricingModel: pricingFrom.pricingModel,
    billable: pricingFrom.billable,
    country: pricingFrom.country ?? (pricingFrom === a ? b : a).country,
    businessNumberId: a.businessNumberId ?? b.businessNumberId,
    pricingSubtype: pricingFrom.pricingSubtype,
  };
}

/** The status carrying pricing wins; with two, the one billed earliest (a on a tie). */
function pickPricingSource(a: NewStatusEvent, b: NewStatusEvent): NewStatusEvent {
  if (!a.billedAt) return b.billedAt ? b : a;
  if (!b.billedAt) return a;
  return b.billedAt < a.billedAt ? b : a;
}
