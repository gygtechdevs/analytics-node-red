import type { Envelope } from '../../domain/envelope';

/** Per-entry result: `dead` goes to the DLQ with the reason, `ack` is done (stored or duplicate). */
export type HandlerOutcome = { outcome: 'ack' } | { outcome: 'dead'; reason: string };

export interface HandlerResult {
  /** One outcome per input envelope, in order. */
  outcomes: HandlerOutcome[];
  /** Rows newly written (replays and duplicates do not count). */
  inserted: number;
}

/**
 * Handles every envelope of one `type@schemaVersion`. Throwing means a transient failure: the
 * caller leaves the entries unacknowledged so they are redelivered.
 */
export interface EventHandler {
  handle(envelopes: Envelope[]): Promise<HandlerResult>;
}
