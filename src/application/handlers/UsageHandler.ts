import type { Envelope } from '../../domain/envelope';
import type { ModelUsageRepository, NewModelUsageEvent } from '../../domain/repositories/ModelUsageRepository';
import type { EventHandler, HandlerOutcome, HandlerResult } from './EventHandler';

/** Bedrock model ids and inference-profile ids: letters, digits and . _ : / - only. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
/** A short identifier, not free text (it is a reporting dimension). */
const PURPOSE = /^[a-z][a-z0-9_]{0,31}$/;
const STATUSES = ['ok', 'error'] as const;
const MAX_TOKENS = 10_000_000;
const MAX_LATENCY_MS = 3_600_000;

type Parsed = { ok: true; event: NewModelUsageEvent } | { ok: false; reason: string };

const fail = (reason: string): Parsed => ({ ok: false, reason });

/** undefined/null = unknown (null); a valid count; or undefined-as-invalid via the sentinel. */
const INVALID = Symbol('invalid');
function nullableInt(value: unknown, max: number): number | null | typeof INVALID {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : INVALID;
}

function parseUsage(envelope: Envelope, now: Date): Parsed {
  const p = envelope.payload;

  let occurredAt = now;
  if (p.occurredAt !== undefined && p.occurredAt !== null) {
    const parsed = typeof p.occurredAt === 'string' ? new Date(p.occurredAt) : new Date(Number.NaN);
    if (Number.isNaN(parsed.getTime())) return fail('occurredAt must be an ISO-8601 date');
    occurredAt = parsed;
  }
  if (typeof p.modelId !== 'string' || !MODEL_ID.test(p.modelId)) {
    return fail('modelId must be a Bedrock model id of 1-200 chars [A-Za-z0-9._:/-]');
  }
  if (typeof p.purpose !== 'string' || !PURPOSE.test(p.purpose)) {
    return fail('purpose must be a lowercase identifier of 1-32 chars [a-z0-9_]');
  }
  if (typeof p.status !== 'string' || !(STATUSES as readonly string[]).includes(p.status)) {
    return fail(`status must be one of ${STATUSES.join(', ')}`);
  }
  const inputTokens = nullableInt(p.inputTokens, MAX_TOKENS);
  if (inputTokens === INVALID) return fail(`inputTokens must be an integer between 0 and ${MAX_TOKENS} or null`);
  const outputTokens = nullableInt(p.outputTokens, MAX_TOKENS);
  if (outputTokens === INVALID) return fail(`outputTokens must be an integer between 0 and ${MAX_TOKENS} or null`);
  const latencyMs = nullableInt(p.latencyMs, MAX_LATENCY_MS);
  if (latencyMs === INVALID) return fail(`latencyMs must be an integer between 0 and ${MAX_LATENCY_MS} or null`);

  // Explicit field-by-field copy: nothing else in the payload can reach storage.
  return {
    ok: true,
    event: {
      sourceId: envelope.sourceId,
      occurredAt,
      modelId: p.modelId,
      purpose: p.purpose,
      status: p.status as 'ok' | 'error',
      inputTokens,
      outputTokens,
      latencyMs,
    },
  };
}

/** `model.usage` v1: validates each payload on its own, then stores the valid ones in one insert. */
export class UsageHandler implements EventHandler {
  constructor(
    private readonly repository: ModelUsageRepository,
    private readonly now: () => Date,
  ) {}

  async handle(envelopes: Envelope[]): Promise<HandlerResult> {
    const now = this.now();
    const outcomes: HandlerOutcome[] = [];
    const events: NewModelUsageEvent[] = [];
    for (const envelope of envelopes) {
      const parsed = parseUsage(envelope, now);
      if (parsed.ok) {
        events.push(parsed.event);
        outcomes.push({ outcome: 'ack' });
      } else {
        outcomes.push({ outcome: 'dead', reason: parsed.reason });
      }
    }
    const inserted = await this.repository.insertMany(events);
    return { outcomes, inserted };
  }
}
