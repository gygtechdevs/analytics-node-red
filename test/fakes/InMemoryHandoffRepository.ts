import type {
  HandoffRepository,
  NewHandoffEvent,
  NewHandoffMessage,
} from '../../src/domain/repositories/HandoffRepository';

/** In-memory repository with the same uniqueness + DO NOTHING semantics as Postgres. */
export class InMemoryHandoffRepository implements HandoffRepository {
  /** By sourceId. */
  readonly events = new Map<string, NewHandoffEvent>();
  /** By messageKey. */
  readonly messages = new Map<string, NewHandoffMessage>();
  /** When set, inserts reject (simulates the database being down). */
  failWith: Error | null = null;

  async insertEvents(events: NewHandoffEvent[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const event of events) {
      if (this.events.has(event.sourceId)) continue;
      this.events.set(event.sourceId, event);
      inserted += 1;
    }
    return inserted;
  }

  async insertMessages(messages: NewHandoffMessage[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const message of messages) {
      const replayed = [...this.messages.values()].some((m) => m.sourceId === message.sourceId);
      if (replayed || this.messages.has(message.messageKey)) continue;
      this.messages.set(message.messageKey, message);
      inserted += 1;
    }
    return inserted;
  }
}
