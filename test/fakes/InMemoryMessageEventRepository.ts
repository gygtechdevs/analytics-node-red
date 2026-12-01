import type {
  ChannelRow,
  DailyRow,
  EventRange,
  EventTotals,
  MessageEventRepository,
  NewMessageEvent,
} from '../../src/domain/repositories/MessageEventRepository';

const inRange = (event: NewMessageEvent, range: EventRange, useChannel = true): boolean =>
  event.occurredAt >= range.from &&
  event.occurredAt < range.to &&
  (!useChannel || !range.channel || event.channel === range.channel);

const countBy = <T>(items: T[], key: (item: T) => string): [string, number][] => {
  const map = new Map<string, number>();
  for (const item of items) map.set(key(item), (map.get(key(item)) ?? 0) + 1);
  return [...map.entries()];
};

/**
 * In-memory repository with the same UNIQUE(source_id) + DO NOTHING semantics as Postgres. The
 * read side mirrors the SQL of PgMessageEventRepository (same filters and ordering).
 */
export class InMemoryMessageEventRepository implements MessageEventRepository {
  readonly rows = new Map<string, NewMessageEvent>();
  /** When set, insertMany rejects (simulates the database being down). */
  failWith: Error | null = null;

  async insertMany(events: NewMessageEvent[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const event of events) {
      if (this.rows.has(event.sourceId)) continue;
      this.rows.set(event.sourceId, event);
      inserted += 1;
    }
    return inserted;
  }

  private select(range: EventRange, useChannel = true): NewMessageEvent[] {
    return [...this.rows.values()].filter((e) => inRange(e, range, useChannel));
  }

  async totals(range: EventRange): Promise<EventTotals> {
    const rows = this.select(range);
    return {
      totalMessages: rows.length,
      uniqueConversations: new Set(rows.map((e) => e.conversationId)).size,
      matchedMessages: rows.filter((e) => e.matched).length,
      errorMessages: rows.filter((e) => e.outcome === 'error').length,
    };
  }

  async byChannel(range: EventRange): Promise<ChannelRow[]> {
    const rows = this.select(range, false);
    return [...new Set(rows.map((e) => e.channel))]
      .map((channel) => {
        const own = rows.filter((e) => e.channel === channel);
        const named = [...own].reverse().find((e) => e.channelName);
        return {
          channel,
          channelName: named?.channelName ?? null,
          messages: own.length,
          conversations: new Set(own.map((e) => e.conversationId)).size,
        };
      })
      .sort((a, b) => b.messages - a.messages || a.channel.localeCompare(b.channel));
  }

  async topTags(range: EventRange, limit: number): Promise<{ tag: string; count: number }[]> {
    return countBy(this.select(range).flatMap((e) => e.tags), (t) => t)
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
      .slice(0, limit);
  }

  async daily(range: EventRange): Promise<DailyRow[]> {
    return countBy(this.select(range), (e) => `${e.occurredAt.toISOString().slice(0, 10)}|${e.channel}`).map(([k, count]) => {
      const [date, channel] = k.split('|') as [string, string];
      return { date, channel, count };
    });
  }

  async topIntents(range: EventRange, limit: number): Promise<{ intent: string; count: number }[]> {
    const intents = this.select(range)
      .filter((e) => e.intent !== null)
      .map((e) => e.intent as string);
    return countBy(intents, (i) => i)
      .map(([intent, count]) => ({ intent, count }))
      .sort((a, b) => b.count - a.count || a.intent.localeCompare(b.intent))
      .slice(0, limit);
  }
}
