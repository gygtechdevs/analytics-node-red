import type {
  ChannelRow,
  DailyRow,
  EventRange,
  EventTotals,
  FilterOptions,
  InsightFilter,
  InteractionGroupRow,
  MessageEventRepository,
  NewFeedback,
  NewMessageEvent,
  NewReply,
  Rating,
  SessionGroupRow,
  SessionStats,
} from '../../src/domain/repositories/MessageEventRepository';
import { UNASSIGNED_MEDIO } from '../../src/domain/repositories/MessageEventRepository';
import type { Medio } from '../../src/domain/repositories/MedioRepository';
import { InMemoryHandoffRepository } from './InMemoryHandoffRepository';
import { InMemoryMedioRepository } from './InMemoryMedioRepository';
import {
  FEEDBACK_MAX_AGE_MS,
  SESSION_INACTIVITY_MS,
  SESSION_LOOKAHEAD_MS,
  SESSION_LOOKBACK_MS,
  isAnswered,
} from '../../src/domain/sessions';

interface Session {
  channel: string;
  sourceKey: string | null;
  conversationId: string;
  anonymous: boolean;
  start: Date;
  end: Date;
  events: Set<NewMessageEvent>;
  rating: Rating | null;
  transferred: boolean;
}

/** A bot event, or advisor traffic (`bot` is null) that only keeps a session going. */
interface Activity {
  channel: string;
  sourceKey: string | null;
  conversationId: string;
  anonymous: boolean;
  occurredAt: Date;
  bot: NewMessageEvent | null;
  requested: boolean;
}

const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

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
  readonly replies = new Map<string, Date>();

  readonly feedback = new Map<string, NewFeedback>();

  constructor(
    private readonly medios = new InMemoryMedioRepository(),
    private readonly handoffs = new InMemoryHandoffRepository(medios),
  ) {
    handoffs.botEvents = () => [...this.rows.values()];
  }

  private handoffActivity(range: EventRange): Activity[] {
    const rows = [
      ...[...this.handoffs.messages.values()].map((m) => ({ ...m, requested: false })),
      ...[...this.handoffs.events.values()].flatMap((e) => (e.type === 'requested' ? [{ ...e, requested: true }] : [])),
    ];
    return rows
      .filter((r) => r.occurredAt >= range.from && r.occurredAt < range.to && (!range.channel || r.channel === range.channel))
      .map((r) => ({
        channel: r.channel,
        sourceKey: this.handoffs.sourceKeyOf(r),
        conversationId: r.conversationId,
        anonymous: false,
        occurredAt: r.occurredAt,
        bot: null,
        requested: r.requested,
      }));
  }

  async insertFeedback(ratings: NewFeedback[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const rating of ratings) {
      if (this.feedback.has(rating.feedbackKey)) continue;
      this.feedback.set(rating.feedbackKey, rating);
      inserted += 1;
    }
    return inserted;
  }

  async insertReplies(replies: NewReply[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const reply of replies) {
      if (this.replies.has(reply.replyKey)) continue;
      this.replies.set(reply.replyKey, reply.deliveredAt);
      inserted += 1;
    }
    return inserted;
  }

  async insertMany(events: NewMessageEvent[]): Promise<number> {
    if (this.failWith) throw this.failWith;
    let inserted = 0;
    for (const event of events) {
      const attempt = [...this.rows.entries()].find(([, row]) => event.replyKey !== null && row.replyKey === event.replyKey);
      if (attempt) {
        const [sourceId, row] = attempt;
        if (row.occurredAt >= event.occurredAt) continue;
        this.rows.set(sourceId, { ...event, sourceId });
        inserted += 1;
        continue;
      }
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
      uniqueConversations: new Set(rows.filter((e) => !e.anonymous).map((e) => e.conversationId)).size,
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
          conversations: new Set(own.filter((e) => !e.anonymous).map((e) => e.conversationId)).size,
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

  private medioOf(channel: string, sourceKey: string | null): Medio | null {
    return this.medios.find(channel, sourceKey);
  }

  private matches(medio: Medio | null, filter: InsightFilter): boolean {
    if (filter.medio === UNASSIGNED_MEDIO ? medio !== null : filter.medio !== undefined && medio?.id !== filter.medio) {
      return false;
    }
    return filter.condicion === undefined || (medio?.tags.includes(filter.condicion) ?? false);
  }

  /** Every session seen in the scan window of `filter`, with its rating. */
  private sessionsFor(filter: InsightFilter): Session[] {
    const range = {
      from: new Date(filter.from.getTime() - SESSION_LOOKBACK_MS),
      to: new Date(filter.to.getTime() + SESSION_LOOKAHEAD_MS),
      channel: filter.channel,
    };
    const activity: Activity[] = [
      ...this.select(range).map((bot) => ({ ...bot, bot, requested: false })),
      ...this.handoffActivity(range),
    ].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const open = new Map<string, Session>();
    const all: Session[] = [];
    for (const a of activity) {
      const key = JSON.stringify([a.channel, a.sourceKey, a.conversationId]);
      let session = a.anonymous ? undefined : open.get(key);
      if (!session || a.occurredAt.getTime() - session.end.getTime() >= SESSION_INACTIVITY_MS) {
        const { channel, sourceKey, conversationId, anonymous, occurredAt: start } = a;
        session = { channel, sourceKey, conversationId, anonymous, start, end: start, events: new Set(), rating: null, transferred: false };
        if (!anonymous) open.set(key, session);
        all.push(session);
      }
      session.end = a.occurredAt;
      session.transferred ||= a.requested;
      if (a.bot) session.events.add(a.bot);
    }
    const sessions = all.filter((s) => s.events.size > 0);
    const ratedAt = new Map<Session, Date>();
    for (const rating of this.feedback.values()) {
      const rated = [...this.rows.values()]
        .filter((e) => !e.anonymous && e.channel === rating.channel && e.sourceKey === rating.sourceKey && e.conversationId === rating.conversationId)
        .filter((e) => e.occurredAt <= rating.anchorAt && e.occurredAt.getTime() > rating.anchorAt.getTime() - FEEDBACK_MAX_AGE_MS)
        .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime())[0];
      const session = rated && sessions.find((s) => s.events.has(rated));
      if (!session || (ratedAt.get(session)?.getTime() ?? -Infinity) > rating.ratedAt.getTime()) continue;
      ratedAt.set(session, rating.ratedAt);
      session.rating = rating.rating;
    }
    return sessions;
  }

  async sessionStats(filter: InsightFilter): Promise<SessionStats> {
    const matching = this.sessionsFor(filter).filter(
      (s) =>
        s.start >= filter.from &&
        s.start < filter.to &&
        this.matches(this.medioOf(s.channel, s.sourceKey), filter) &&
        (filter.feedback === undefined || (s.rating ?? 'none') === filter.feedback),
    );
    const byGroup = new Map<string, Session[]>();
    for (const s of matching) {
      const medio = this.medioOf(s.channel, s.sourceKey);
      const key = JSON.stringify([utcDay(s.start), s.channel, medio?.name ?? null, medio?.tags ?? []]);
      byGroup.set(key, [...(byGroup.get(key) ?? []), s]);
    }
    const identified = (own: Session[]) => own.filter((s) => !s.anonymous);
    const groups: SessionGroupRow[] = [...byGroup.entries()].map(([key, own]) => {
      const [date, channel, medio, condiciones] = JSON.parse(key) as [string, string, string | null, string[]];
      const perUser = countBy(identified(own), (s) => s.conversationId);
      return {
        date,
        channel,
        medio,
        condiciones,
        sessions: own.length,
        anonymousSessions: own.length - identified(own).length,
        durationMs: own.reduce((sum, s) => sum + (s.end.getTime() - s.start.getTime()), 0),
        users: perUser.length,
        uniqueUsers: perUser.filter(([, n]) => n === 1).length,
        positive: own.filter((s) => s.rating === 'positive').length,
        negative: own.filter((s) => s.rating === 'negative').length,
        transferredSessions: own.filter((s) => s.transferred).length,
      };
    });
    const perUser = countBy(identified(matching), (s) => s.conversationId);
    return { groups, users: { total: perUser.length, unique: perUser.filter(([, n]) => n === 1).length } };
  }

  async interactionGroups(filter: InsightFilter): Promise<InteractionGroupRow[]> {
    const groups = new Map<string, InteractionGroupRow>();
    const kept =
      filter.feedback === undefined
        ? null
        : new Set(this.sessionsFor(filter).filter((s) => (s.rating ?? 'none') === filter.feedback).flatMap((s) => [...s.events]));
    for (const e of this.select(filter)) {
      if (kept && !kept.has(e)) continue;
      const medio = this.medioOf(e.channel, e.sourceKey);
      if (!this.matches(medio, filter)) continue;
      const date = utcDay(e.occurredAt);
      const key = JSON.stringify([date, e.channel, medio?.name ?? null]);
      const row = groups.get(key) ?? {
        date, channel: e.channel, medio: medio?.name ?? null, condiciones: medio?.tags ?? [], interactions: 0, answered: 0,
      };
      row.interactions += 1;
      if (e.replyKey === null ? isAnswered(e) : this.replies.has(e.replyKey)) row.answered += 1;
      groups.set(key, row);
    }
    return [...groups.values()];
  }

  async filterOptions(range: EventRange): Promise<FilterOptions> {
    const rows = this.select(range, false);
    const medios = new Map<string, Medio>();
    for (const e of rows) {
      const medio = this.medioOf(e.channel, e.sourceKey);
      if (medio) medios.set(medio.id, medio);
    }
    return {
      channels: [...new Set(rows.map((e) => e.channel))],
      medios: [...medios.values()].map(({ id, name }) => ({ id, name })),
      condiciones: [...new Set([...medios.values()].flatMap((m) => m.tags))],
    };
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
