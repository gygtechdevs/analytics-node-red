import type { EventOutcome } from './repositories/MessageEventRepository';

/**
 * A session is a run of events of the same (channel, conversationId) where each event comes less
 * than this long after the previous one. An idle time of exactly this value starts a new session.
 */
export const SESSION_INACTIVITY_MS = 30 * 60 * 1000;

/**
 * How far before the range start events are read. One inactivity window is exactly enough: an event
 * at or after `from` continues an older session if and only if its previous event is inside it, so
 * no session is ever split falsely. A session belongs to a range only if it STARTED in the range.
 */
export const SESSION_LOOKBACK_MS = SESSION_INACTIVITY_MS;

/**
 * How far past the range end events are read, so a session that started inside the range keeps its
 * real end. Activity later than this is not counted in that session's duration.
 */
export const SESSION_LOOKAHEAD_MS = 24 * 60 * 60 * 1000;

/**
 * A rating belongs to the session of the latest message of its conversation at or before its anchor,
 * provided that message is less than this old. Older than that, the rating is attributed to nothing.
 */
export const FEEDBACK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Handoff traffic without a source key takes the one of the latest bot message of its conversation,
 * looking back at most this long.
 */
export const HANDOFF_SOURCE_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/**
 * Rule for UNTRACKED events only (no replyKey: historical rows, or reply tracking off). Tracked
 * events are answered iff their reply was delivered.
 *
 * An interaction is answered when a Node-RED flow handled it without failing: an intent or a direct
 * step (`ok`), or the fallback flow (`no_intent` WITH a routed step). `no_intent` without a routed
 * step only gets the gateway's fixed "not understood" text, and `error` only the error text.
 */
export function isAnswered(event: { outcome: EventOutcome; routedStep: string | null }): boolean {
  return event.outcome === 'ok' || (event.outcome === 'no_intent' && event.routedStep !== null);
}
