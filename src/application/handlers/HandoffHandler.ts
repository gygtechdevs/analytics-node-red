import type { Envelope, HandoffEventType } from '../../domain/envelope';
import type {
  HandoffOrigin,
  HandoffRepository,
  NewHandoffEvent,
  NewHandoffMessage,
} from '../../domain/repositories/HandoffRepository';
import { isValidSourceKey } from '../../domain/sourceKey';
import type { EventHandler, HandlerOutcome, HandlerResult } from './EventHandler';
import { CHANNEL_PATTERN, HASH_PATTERN } from './RoutedHandler';

/** Opaque ids from the back and the gateway. No spaces or `@`, so no names or emails. */
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
/** No `.` or `=`: a raw WhatsApp message id (`wamid.…`) encodes the end user's number. */
const MESSAGE_KEY_PATTERN = /^[A-Za-z0-9_:-]{1,128}$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_INTENT_LENGTH = 120;
const MAX_TAGS = 10;
const MAX_TAG_LENGTH = 40;

type Payload = Record<string, unknown>;

class InvalidPayload extends Error {}

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new InvalidPayload(reason);
}

const matching = (p: Payload, field: string, pattern: RegExp): string => {
  const value = p[field];
  check(typeof value === 'string' && pattern.test(value), `${field} must be an opaque id (${pattern.source})`);
  return value;
};
const id = (p: Payload, field: string): string => matching(p, field, ID_PATTERN);

const oneOf = <T extends string>(p: Payload, field: string, values: readonly T[]): T => {
  const value = p[field];
  check(values.includes(value as T), `${field} must be one of ${values.join(', ')}`);
  return value as T;
};

const occurredAt = (p: Payload): Date => {
  const value = p.occurredAt;
  const date = typeof value === 'string' && ISO_INSTANT.test(value) ? new Date(value) : null;
  check(date && !Number.isNaN(date.getTime()), 'occurredAt must be an ISO-8601 instant with a timezone');
  return date;
};

function origin(p: Payload): HandoffOrigin {
  const { channel, conversationId, sourceKey } = p;
  check(typeof channel === 'string' && CHANNEL_PATTERN.test(channel), 'channel must match [a-z0-9_-], 1-32 chars');
  check(
    typeof conversationId === 'string' && HASH_PATTERN.test(conversationId),
    'conversationId must be a 64-char lowercase hex hash',
  );
  // As in message.routed, an unusable optional source key is dropped, not dead-lettered.
  return { channel, conversationId, sourceKey: isValidSourceKey(channel, sourceKey) ? sourceKey : null };
}

function intent(p: Payload): string | null {
  const value = p.intent;
  if (value === undefined || value === null) return null;
  check(
    typeof value === 'string' && value.length > 0 && value.length <= MAX_INTENT_LENGTH,
    `intent must be a string of 1-${MAX_INTENT_LENGTH} chars or null`,
  );
  return value;
}

function tags(p: Payload): string[] {
  const value = p.tags ?? [];
  check(
    Array.isArray(value) &&
      value.length <= MAX_TAGS &&
      value.every((t) => typeof t === 'string' && t.length > 0 && t.length <= MAX_TAG_LENGTH),
    `tags must be an array of up to ${MAX_TAGS} strings (1-${MAX_TAG_LENGTH} chars)`,
  );
  return value as string[];
}

type EventParser = (p: Payload, sourceId: string) => NewHandoffEvent;

const PARSERS: Record<Exclude<HandoffEventType, 'handoff.message'>, EventParser> = {
  'handoff.requested': (p, sourceId) => ({
    type: 'requested',
    sourceId,
    occurredAt: occurredAt(p),
    handoffId: id(p, 'handoffId'),
    ...origin(p),
    groupId: id(p, 'groupId'),
    derivationId: typeof p.derivationId === 'string' && ID_PATTERN.test(p.derivationId) ? p.derivationId : null,
    intent: intent(p),
    tags: tags(p),
  }),
  'handoff.rejected': (p, sourceId) => ({
    type: 'rejected',
    sourceId,
    occurredAt: occurredAt(p),
    requestId: id(p, 'requestId'),
    ...origin(p),
    reason: oneOf(p, 'reason', ['out_of_hours', 'unavailable']),
  }),
  'handoff.assigned': (p, sourceId) => ({
    type: 'assigned',
    sourceId,
    occurredAt: occurredAt(p),
    handoffId: id(p, 'handoffId'),
    groupId: p.groupId === undefined || p.groupId === null ? null : id(p, 'groupId'),
    advisorKey: id(p, 'advisorKey'),
    mode: oneOf(p, 'mode', ['manual', 'auto']),
  }),
  'handoff.first_response': (p, sourceId) => ({
    type: 'first_response',
    sourceId,
    occurredAt: occurredAt(p),
    handoffId: id(p, 'handoffId'),
    advisorKey: id(p, 'advisorKey'),
  }),
  'handoff.transferred': (p, sourceId) => {
    const handoffId = id(p, 'handoffId');
    const newHandoffId = id(p, 'newHandoffId');
    check(newHandoffId !== handoffId, 'newHandoffId must differ from handoffId');
    return { type: 'transferred', sourceId, occurredAt: occurredAt(p), handoffId, newHandoffId, groupId: id(p, 'groupId') };
  },
  'handoff.closed': (p, sourceId) => ({
    type: 'closed',
    sourceId,
    occurredAt: occurredAt(p),
    handoffId: id(p, 'handoffId'),
    reason: oneOf(p, 'resolution', ['finished', 'live_unavailable']) === 'finished' ? null : 'live_unavailable',
  }),
  'handoff.expired': (p, sourceId) => ({
    type: 'expired',
    sourceId,
    occurredAt: occurredAt(p),
    handoffId: id(p, 'handoffId'),
    reason: p.reason === undefined ? null : oneOf<'live_unavailable'>(p, 'reason', ['live_unavailable']),
  }),
};

const parseMessage = (p: Payload, sourceId: string): NewHandoffMessage => ({
  sourceId,
  occurredAt: occurredAt(p),
  messageKey: matching(p, 'messageKey', MESSAGE_KEY_PATTERN),
  ...origin(p),
  sender: oneOf(p, 'sender', ['client', 'advisor']),
});

/** Validates each payload on its own, then stores the valid ones in one insert. */
class HandoffHandler<T> implements EventHandler {
  constructor(
    private readonly parse: (p: Payload, sourceId: string) => T,
    private readonly insert: (records: T[]) => Promise<number>,
  ) {}

  async handle(envelopes: Envelope[]): Promise<HandlerResult> {
    const records: T[] = [];
    const outcomes = envelopes.map((envelope): HandlerOutcome => {
      try {
        records.push(this.parse(envelope.payload, envelope.sourceId));
        return { outcome: 'ack' };
      } catch (error) {
        if (error instanceof InvalidPayload) return { outcome: 'dead', reason: error.message };
        throw error;
      }
    });
    return { outcomes, inserted: await this.insert(records) };
  }
}

/** Registry entries for every `handoff.*` v1 event. */
export function createHandoffHandlers(repository: HandoffRepository): Record<string, EventHandler> {
  const events = Object.entries(PARSERS).map(
    ([type, parse]) => [`${type}@1`, new HandoffHandler(parse, (r) => repository.insertEvents(r))] as const,
  );
  return {
    ...Object.fromEntries(events),
    'handoff.message@1': new HandoffHandler(parseMessage, (r) => repository.insertMessages(r)),
  };
}
