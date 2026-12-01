/** One entry of a stream, as delivered to a consumer-group member. */
export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
  /** How many times this entry has been delivered to the group (1 on first delivery). */
  deliveries: number;
}

/**
 * Port over an append-only stream with consumer groups (Redis Streams semantics).
 * Entries stay pending until acknowledged; unacknowledged entries can be re-claimed.
 */
export interface IStreamBus {
  /** Appends an entry and returns its id. `maxLen` trims approximately (MAXLEN ~). */
  add(
    stream: string,
    fields: Record<string, string>,
    options?: { maxLen?: number }
  ): Promise<string>;
  /**
   * Creates the group (and the stream) if missing. Idempotent. `startId` is the id the group
   * starts after ("0" = whole stream, "$" = only new entries, or an explicit stream id).
   */
  ensureGroup(stream: string, group: string, startId?: string): Promise<void>;
  /** Reads never-delivered entries for this consumer. Waits up to `blockMs` when empty. */
  readGroup(
    stream: string,
    group: string,
    consumer: string,
    options: { count: number; blockMs: number }
  ): Promise<StreamEntry[]>;
  /** Takes over pending entries idle for at least `minIdleMs` (XAUTOCLAIM). */
  claimStale(
    stream: string,
    group: string,
    consumer: string,
    options: { minIdleMs: number; count: number }
  ): Promise<StreamEntry[]>;
  ack(stream: string, group: string, ids: string[]): Promise<void>;
}
