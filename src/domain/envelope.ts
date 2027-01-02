export const HANDOFF_EVENT_TYPES = [
  'handoff.requested',
  'handoff.rejected',
  'handoff.assigned',
  'handoff.first_response',
  'handoff.transferred',
  'handoff.closed',
  'handoff.expired',
  'handoff.message',
] as const;
export type HandoffEventType = (typeof HANDOFF_EVENT_TYPES)[number];

export const ANALYTICS_EVENT_TYPES = [
  'message.routed',
  'message.reply',
  'message.status',
  'model.usage',
  'session.feedback',
  ...HANDOFF_EVENT_TYPES,
] as const;
export type AnalyticsEventType = (typeof ANALYTICS_EVENT_TYPES)[number];

/** Schema versions this service can decode, per event type. */
const SUPPORTED_VERSIONS: Record<AnalyticsEventType, readonly number[]> = {
  'message.routed': [1],
  'message.reply': [1],
  'message.status': [1],
  'model.usage': [1],
  'session.feedback': [1],
  'handoff.requested': [1],
  'handoff.rejected': [1],
  'handoff.assigned': [1],
  'handoff.first_response': [1],
  'handoff.transferred': [1],
  'handoff.closed': [1],
  'handoff.expired': [1],
  'handoff.message': [1],
};

export interface Envelope {
  type: AnalyticsEventType;
  schemaVersion: number;
  /** Idempotency key: the producer's eventId, or the stream entry id for legacy entries. */
  sourceId: string;
  payload: Record<string, unknown>;
}

export type EnvelopeResult = { ok: true; envelope: Envelope } | { ok: false; reason: string };

const isEventType = (value: string): value is AnalyticsEventType =>
  (ANALYTICS_EVENT_TYPES as readonly string[]).includes(value);

function parsePayload(raw: string | undefined): Record<string, unknown> | null {
  if (raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Decodes a stream entry. A missing `type` is a legacy entry (message.routed v1). Failures carry
 * a reason that goes to the DLQ; they never throw.
 */
export function parseEnvelope(entry: { id: string; fields: Record<string, string> }): EnvelopeResult {
  const { fields } = entry;
  const type = fields.type ?? 'message.routed';
  if (!isEventType(type)) return { ok: false, reason: 'unknown type' };

  const schemaVersion = fields.schemaVersion === undefined ? 1 : Number(fields.schemaVersion);
  if (!SUPPORTED_VERSIONS[type].includes(schemaVersion)) {
    return { ok: false, reason: 'unsupported schemaVersion' };
  }

  const payload = parsePayload(fields.payload);
  if (!payload) return { ok: false, reason: 'invalid payload' };

  const eventId = fields.eventId?.trim();
  return { ok: true, envelope: { type, schemaVersion, sourceId: eventId || entry.id, payload } };
}
