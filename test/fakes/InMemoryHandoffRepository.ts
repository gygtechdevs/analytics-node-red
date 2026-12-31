import { RECONTACT_WINDOW_MS } from '../../src/domain/handoffs';
import type {
  HandoffEpisode,
  HandoffFilter,
  HandoffRejection,
  HandoffRepository,
  HandoffSender,
  NewHandoffEvent,
  NewHandoffMessage,
} from '../../src/domain/repositories/HandoffRepository';
import { UNASSIGNED_MEDIO, type NewMessageEvent } from '../../src/domain/repositories/MessageEventRepository';
import { HANDOFF_SOURCE_LOOKBACK_MS, SESSION_INACTIVITY_MS } from '../../src/domain/sessions';
import { InMemoryMedioRepository } from './InMemoryMedioRepository';

type Of<T extends NewHandoffEvent['type']> = Extract<NewHandoffEvent, { type: T }>;
interface Located {
  channel: string;
  sourceKey: string | null;
  conversationId: string;
  occurredAt: Date;
}

/** In-memory repository with the same uniqueness + DO NOTHING semantics as Postgres. */
export class InMemoryHandoffRepository implements HandoffRepository {
  /** By sourceId. */
  readonly events = new Map<string, NewHandoffEvent>();
  /** By messageKey. */
  readonly messages = new Map<string, NewHandoffMessage>();
  /** When set, inserts reject (simulates the database being down). */
  failWith: Error | null = null;
  /** Bot messages, set by the message repository that shares this one. */
  botEvents: () => NewMessageEvent[] = () => [];

  constructor(private readonly medios = new InMemoryMedioRepository()) {}

  /** As handoffSourceKey in the SQL. */
  sourceKeyOf(row: Located): string | null {
    if (row.sourceKey !== null) return row.sourceKey;
    const time = row.occurredAt.getTime();
    const nearest = this.botEvents()
      .filter(
        (e) =>
          !e.anonymous &&
          e.sourceKey !== null &&
          e.channel === row.channel &&
          e.conversationId === row.conversationId &&
          e.occurredAt.getTime() < time + SESSION_INACTIVITY_MS &&
          e.occurredAt.getTime() > time - HANDOFF_SOURCE_LOOKBACK_MS,
      )
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())[0];
    return nearest?.sourceKey ?? null;
  }

  private matches(row: Located, filter: HandoffFilter): boolean {
    if (row.occurredAt < filter.from || row.occurredAt >= filter.to) return false;
    if (filter.channel && row.channel !== filter.channel) return false;
    const medio = this.medios.find(row.channel, this.sourceKeyOf(row));
    if (filter.medio === UNASSIGNED_MEDIO ? medio !== null : filter.medio !== undefined && medio?.id !== filter.medio) {
      return false;
    }
    return filter.condicion === undefined || (medio?.tags.includes(filter.condicion) ?? false);
  }

  private ofType<T extends NewHandoffEvent['type']>(type: T): Of<T>[] {
    return [...this.events.values()].filter((e): e is Of<T> => e.type === type);
  }

  private interrupted(type: 'closed' | 'expired', handoffId: string): boolean {
    return this.ofType(type).some((e) => e.handoffId === handoffId && e.reason !== null);
  }

  /** Closes and expiries with a reason are left out, as in the SQL. */
  private earliest(type: 'assigned' | 'first_response' | 'closed' | 'transferred' | 'expired', handoffId: string): Date | null {
    const times = this.ofType(type)
      .filter((e) => e.handoffId === handoffId && !('reason' in e && e.reason !== null))
      .map((e) => e.occurredAt.getTime());
    return times.length === 0 ? null : new Date(Math.min(...times));
  }

  async episodes(filter: HandoffFilter): Promise<HandoffEpisode[]> {
    const attempts = [...this.ofType('requested'), ...this.ofType('rejected')];
    const episodes: HandoffEpisode[] = [];
    for (const root of this.ofType('requested').filter((e) => this.matches(e, filter))) {
      const chain = [{ handoffId: root.handoffId, startedAt: root.occurredAt, groupId: root.groupId, isTransfer: false }];
      const seen = new Set([root.handoffId]);
      for (const { handoffId, ...episode } of chain) {
        for (const t of this.ofType('transferred').filter((e) => e.handoffId === handoffId)) {
          if (seen.has(t.newHandoffId)) continue;
          seen.add(t.newHandoffId);
          chain.push({ handoffId: t.newHandoffId, startedAt: t.occurredAt, groupId: t.groupId, isTransfer: true });
        }
        const closedAt = this.earliest('closed', handoffId);
        episodes.push({
          ...episode,
          intent: root.intent,
          assignedAt: this.earliest('assigned', handoffId),
          firstResponseAt: this.earliest('first_response', handoffId),
          closedAt,
          transferredAt: this.earliest('transferred', handoffId),
          expiredAt: this.earliest('expired', handoffId),
          liveUnavailableClosed: this.interrupted('closed', handoffId),
          liveUnavailableExpired: this.interrupted('expired', handoffId),
          recontacted:
            closedAt !== null &&
            attempts.some(
              (a) =>
                a.channel === root.channel &&
                a.conversationId === root.conversationId &&
                a.occurredAt > closedAt &&
                a.occurredAt.getTime() <= closedAt.getTime() + RECONTACT_WINDOW_MS,
            ),
        });
      }
    }
    return episodes;
  }

  async rejections(filter: HandoffFilter): Promise<HandoffRejection[]> {
    return this.ofType('rejected')
      .filter((e) => this.matches(e, filter))
      .map(({ occurredAt, reason }) => ({ occurredAt, reason }));
  }

  async messageCounts(filter: HandoffFilter): Promise<Record<HandoffSender, number>> {
    const counts = { client: 0, advisor: 0 };
    for (const message of this.messages.values()) if (this.matches(message, filter)) counts[message.sender] += 1;
    return counts;
  }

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
