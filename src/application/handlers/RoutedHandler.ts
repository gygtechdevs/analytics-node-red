import type { Envelope } from '../../domain/envelope';
import type {
  EventOutcome,
  MessageEventRepository,
  NewMessageEvent,
} from '../../domain/repositories/MessageEventRepository';
import { isValidSourceKey } from '../../domain/sourceKey';
import type { EventHandler, HandlerOutcome, HandlerResult } from './EventHandler';

export const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** Salted SHA-256 hex digest. Anything else (e.g. a raw phone number) is refused. */
export const HASH_PATTERN = /^[a-f0-9]{64}$/;
const OUTCOMES: readonly EventOutcome[] = ['ok', 'no_intent', 'error'];
const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 40;

type Parsed = { ok: true; event: NewMessageEvent } | { ok: false; reason: string };

const fail = (reason: string): Parsed => ({ ok: false, reason });

function nullableString(value: unknown, max: number): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : undefined;
}

function nullableInt(value: unknown, min: number, max: number): number | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max ? value : undefined;
}

function parseRouted(envelope: Envelope, now: Date): Parsed {
  const p = envelope.payload;

  let occurredAt = now;
  if (p.occurredAt !== undefined && p.occurredAt !== null) {
    const parsed = typeof p.occurredAt === 'string' ? new Date(p.occurredAt) : new Date(Number.NaN);
    if (Number.isNaN(parsed.getTime())) return fail('occurredAt must be an ISO-8601 date');
    occurredAt = parsed;
  }
  if (typeof p.channel !== 'string' || !CHANNEL_PATTERN.test(p.channel)) {
    return fail('channel must match [a-z0-9_-], 1-32 chars');
  }
  if (typeof p.conversationId !== 'string' || !HASH_PATTERN.test(p.conversationId)) {
    return fail('conversationId must be a 64-char lowercase hex hash');
  }
  if (typeof p.matched !== 'boolean') return fail('matched must be a boolean');
  if (typeof p.outcome !== 'string' || !OUTCOMES.includes(p.outcome as EventOutcome)) {
    return fail(`outcome must be one of ${OUTCOMES.join(', ')}`);
  }
  const tags = p.tags ?? [];
  if (
    !Array.isArray(tags) ||
    tags.length > MAX_TAGS ||
    tags.some((t) => typeof t !== 'string' || t.length === 0 || t.length > MAX_TAG_LENGTH)
  ) {
    return fail(`tags must be an array of up to ${MAX_TAGS} strings (1-${MAX_TAG_LENGTH} chars)`);
  }
  const channelName = nullableString(p.channelName, 80);
  if (channelName === undefined) return fail('channelName must be a string of 1-80 chars or null');
  const intent = nullableString(p.intent, 120);
  if (intent === undefined) return fail('intent must be a string of 1-120 chars or null');
  const routedStep = nullableString(p.routedStep, 200);
  if (routedStep === undefined) return fail('routedStep must be a string of 1-200 chars or null');
  const nodeRedStatus = nullableInt(p.nodeRedStatus, 100, 599);
  if (nodeRedStatus === undefined) return fail('nodeRedStatus must be an integer between 100 and 599 or null');
  const durationMs = nullableInt(p.durationMs, 0, 3_600_000);
  if (durationMs === undefined) return fail('durationMs must be an integer between 0 and 3600000 or null');

  return {
    ok: true,
    event: {
      sourceId: envelope.sourceId,
      schemaVersion: envelope.schemaVersion,
      occurredAt,
      channel: p.channel,
      channelName,
      // Additive v1 fields. They only enrich the event, so a bad value is dropped, not dead-lettered.
      sourceKey: isValidSourceKey(p.channel, p.sourceKey) ? p.sourceKey : null,
      anonymous: p.anonymous === true,
      replyKey: typeof p.replyKey === 'string' && HASH_PATTERN.test(p.replyKey) ? p.replyKey : null,
      conversationId: p.conversationId,
      intent,
      matched: p.matched,
      tags: tags as string[],
      routedStep,
      outcome: p.outcome as EventOutcome,
      nodeRedStatus,
      durationMs,
    },
  };
}

/** `message.routed` v1: validates each payload on its own, then stores the valid ones in one insert. */
export class RoutedHandler implements EventHandler {
  constructor(
    private readonly repository: MessageEventRepository,
    private readonly now: () => Date
  ) {}

  async handle(envelopes: Envelope[]): Promise<HandlerResult> {
    const now = this.now();
    const outcomes: HandlerOutcome[] = [];
    const events: NewMessageEvent[] = [];
    for (const envelope of envelopes) {
      const parsed = parseRouted(envelope, now);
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
