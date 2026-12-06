import type { Envelope } from '../../domain/envelope';
import type { StatusEventRepository } from '../../domain/repositories/StatusEventRepository';
import { mergeStatus, type NewStatusEvent } from '../../domain/statusMerge';
import type { EventHandler, HandlerOutcome, HandlerResult } from './EventHandler';

/** ISO 3166-1 alpha-2, as derived by the gateway. Anything longer (e.g. a number) is refused. */
const COUNTRY = /^[A-Z]{2}$/;
const MAX_ERROR_CODES = 20;
/** Meta ids are digit strings. Optional: older producers do not send it. */
const BUSINESS_NUMBER_ID = /^\d{1,32}$/;

type Parsed = { ok: true; event: NewStatusEvent } | { ok: false; reason: string };

const fail = (reason: string): Parsed => ({ ok: false, reason });

const nullableText = (value: unknown, max: number): string | null | undefined => {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
};

function parseStatus(envelope: Envelope, now: Date): Parsed {
  const p = envelope.payload;

  if (typeof p.wamid !== 'string' || p.wamid.length === 0 || p.wamid.length > 128) {
    return fail('wamid must be a string of 1-128 chars');
  }
  if (typeof p.status !== 'string' || p.status.length === 0 || p.status.length > 32) {
    return fail('status must be a string of 1-32 chars');
  }
  let occurredAt = now;
  if (p.timestamp !== undefined && p.timestamp !== null) {
    const parsed = typeof p.timestamp === 'string' ? new Date(p.timestamp) : new Date(Number.NaN);
    if (Number.isNaN(parsed.getTime())) return fail('timestamp must be an ISO-8601 date');
    occurredAt = parsed;
  }
  const codes = p.errorCodes ?? [];
  if (
    !Array.isArray(codes) ||
    codes.length > MAX_ERROR_CODES ||
    codes.some((c) => (typeof c !== 'number' && typeof c !== 'string') || String(c).length > 32)
  ) {
    return fail(`errorCodes must be an array of up to ${MAX_ERROR_CODES} numbers or strings`);
  }
  if (p.country !== undefined && p.country !== null && !(typeof p.country === 'string' && COUNTRY.test(p.country))) {
    return fail('country must be an ISO alpha-2 code or null');
  }

  const numberId = p.phoneNumberId ?? null;
  if (numberId !== null && !(typeof numberId === 'string' && BUSINESS_NUMBER_ID.test(numberId))) {
    return fail('phoneNumberId must be a string of 1-32 digits or null');
  }

  let pricingSubtype: string | null = null;
  let pricingType: string | null = null;
  let pricingCategory: string | null = null;
  let pricingModel: string | null = null;
  let billable: boolean | null = null;
  const hasPricing = p.pricing !== undefined && p.pricing !== null;
  if (hasPricing) {
    const pricing = p.pricing;
    if (typeof pricing !== 'object' || Array.isArray(pricing)) return fail('pricing must be an object or null');
    const raw = pricing as Record<string, unknown>;
    const type = nullableText(raw.type, 64);
    const category = nullableText(raw.category, 64);
    const model = nullableText(raw.pricingModel, 64);
    const subtype = nullableText(raw.subtype, 64);
    if (type === undefined || category === undefined || model === undefined || subtype === undefined) {
      return fail('pricing type, subtype, category and pricingModel must be strings of 1-64 chars or null');
    }
    if (raw.billable !== undefined && raw.billable !== null && typeof raw.billable !== 'boolean') {
      return fail('pricing.billable must be a boolean or null');
    }
    pricingType = type;
    pricingCategory = category;
    pricingModel = model;
    pricingSubtype = subtype;
    billable = typeof raw.billable === 'boolean' ? raw.billable : null;
  }

  return {
    ok: true,
    event: {
      sourceId: envelope.sourceId,
      wamid: p.wamid,
      status: p.status,
      occurredAt,
      billedAt: hasPricing ? occurredAt : null,
      errorCodes: [...new Set(codes.map(String))].sort(),
      pricingType,
      pricingCategory,
      pricingModel,
      billable,
      country: typeof p.country === 'string' ? p.country : null,
      businessNumberId: numberId,
      pricingSubtype,
    },
  };
}

/**
 * `message.status` v1: validates each payload on its own, merges events of the same wamid inside
 * the batch (a single upsert cannot touch a row twice), then upserts with the monotonic merge.
 */
export class StatusHandler implements EventHandler {
  constructor(
    private readonly repository: StatusEventRepository,
    private readonly now: () => Date
  ) {}

  async handle(envelopes: Envelope[]): Promise<HandlerResult> {
    const now = this.now();
    const outcomes: HandlerOutcome[] = [];
    const byWamid = new Map<string, NewStatusEvent>();
    for (const envelope of envelopes) {
      const parsed = parseStatus(envelope, now);
      if (!parsed.ok) {
        outcomes.push({ outcome: 'dead', reason: parsed.reason });
        continue;
      }
      const existing = byWamid.get(parsed.event.wamid);
      byWamid.set(parsed.event.wamid, existing ? mergeStatus(existing, parsed.event) : parsed.event);
      outcomes.push({ outcome: 'ack' });
    }
    const inserted = byWamid.size > 0 ? await this.repository.upsertMany([...byWamid.values()]) : 0;
    return { outcomes, inserted };
  }
}
