import { ApplicationError } from '../errors/ApplicationError';
import type {
  EventRange,
  FilterOptions,
  InsightFilter,
  MessageEventRepository,
  SessionStats,
} from '../../domain/repositories/MessageEventRepository';
import {
  FEEDBACK_FILTERS,
  UNASSIGNED_MEDIO,
  type FeedbackFilter,
  type SessionGroupRow,
} from '../../domain/repositories/MessageEventRepository';
import { CHANNEL_PATTERN } from '../handlers/RoutedHandler';
import { MAX_TAG_LENGTH, MEDIO_ID } from './MediosUseCases';
import { DAY_MS, resolveDateWindow, type DateWindow } from '../dates';

export const MAX_LIMIT = 50;

export interface RawQuery {
  from?: unknown;
  to?: unknown;
  channel?: unknown;
  medio?: unknown;
  condicion?: unknown;
  feedback?: unknown;
  limit?: unknown;
}

const pct = (part: number, total: number): number => (total === 0 ? 0 : round((part / total) * 100, 2));

const compared = (value: number, previous: number) => ({
  previous,
  deltaPct: previous === 0 ? null : round(((value - previous) / previous) * 100, 1),
});

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** date, channel, medio (rows without a medio last); done here so it never depends on a DB collation. */
const byGroupKey = (
  a: { date: string; channel: string; medio: string | null },
  b: { date: string; channel: string; medio: string | null },
): number =>
  compareText(a.date, b.date) ||
  compareText(a.channel, b.channel) ||
  (a.medio === null ? (b.medio === null ? 0 : 1) : b.medio === null ? -1 : compareText(a.medio, b.medio));

const groupKey = (g: { date: string; channel: string; medio: string | null }): string =>
  JSON.stringify([g.date, g.channel, g.medio]);

/** Feedback of the sessions that started in a row. A rating is per session, so is every percentage. */
const sessionFeedback = (g: SessionGroupRow | undefined) => {
  const sessions = g?.sessions ?? 0;
  const positive = g?.positive ?? 0;
  const negative = g?.negative ?? 0;
  const none = sessions - positive - negative;
  return {
    sessions,
    positive,
    positivePct: pct(positive, sessions),
    negative,
    negativePct: pct(negative, sessions),
    none,
    nonePct: pct(none, sessions),
  };
};

const sortedOptions = (options: FilterOptions): FilterOptions => ({
  channels: [...options.channels].sort(compareText),
  medios: [...options.medios].sort((a, b) => compareText(a.name, b.name)),
  condiciones: [...options.condiciones].sort(compareText),
});

const sessionTotals = (stats: SessionStats) => {
  const sessions = stats.groups.reduce((sum, g) => sum + g.sessions, 0);
  const durationMs = stats.groups.reduce((sum, g) => sum + g.durationMs, 0);
  // Anonymous sessions are single events with an unknown duration: they stay out of the average.
  const timed = sessions - stats.groups.reduce((sum, g) => sum + g.anonymousSessions, 0);
  return { sessions, avgDurationSeconds: timed === 0 ? 0 : Math.round(durationMs / timed / 1000) };
};

interface Window extends DateWindow {
  channel?: string | undefined;
}

const round = (value: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

export class AnalyticsUseCases {
  constructor(
    private readonly repository: MessageEventRepository,
    private readonly now: () => Date,
  ) {}

  private window(query: RawQuery): Window {
    const { start, end, days } = resolveDateWindow(query, this.now());
    let channel: string | undefined;
    if (query.channel !== undefined && query.channel !== '') {
      if (typeof query.channel !== 'string' || !CHANNEL_PATTERN.test(query.channel)) {
        throw new ApplicationError('channel is invalid', 400);
      }
      channel = query.channel;
    }
    return { start, end, days, channel };
  }

  private limit(query: RawQuery, fallback: number): number {
    if (query.limit === undefined || query.limit === '') return fallback;
    const n = typeof query.limit === 'string' && /^\d+$/.test(query.limit) ? Number.parseInt(query.limit, 10) : Number.NaN;
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) {
      throw new ApplicationError(`limit must be an integer between 1 and ${MAX_LIMIT}`, 400);
    }
    return n;
  }

  private range(w: Window): EventRange {
    return { from: w.start, to: w.end, channel: w.channel };
  }

  async summary(query: RawQuery) {
    const w = this.window(query);
    const previous: EventRange = {
      from: new Date(w.start.getTime() - w.days * DAY_MS),
      to: w.start,
      channel: w.channel,
    };
    const [current, prev] = await Promise.all([this.repository.totals(this.range(w)), this.repository.totals(previous)]);
    const total = current.totalMessages;
    return {
      totalMessages: total,
      uniqueConversations: current.uniqueConversations,
      matchedRate: total === 0 ? 0 : round(current.matchedMessages / total, 4),
      errorRate: total === 0 ? 0 : round(current.errorMessages / total, 4),
      previousPeriod: {
        totalMessages: prev.totalMessages,
        deltaPct: prev.totalMessages === 0 ? null : round(((total - prev.totalMessages) / prev.totalMessages) * 100, 1),
      },
    };
  }

  byChannel(query: RawQuery) {
    return this.repository.byChannel(this.range(this.window(query)));
  }

  async topTags(query: RawQuery) {
    const w = this.window(query);
    const limit = this.limit(query, 3);
    const [rows, totals] = await Promise.all([
      this.repository.topTags(this.range(w), limit),
      this.repository.totals(this.range(w)),
    ]);
    return rows.map((r) => ({
      tag: r.tag,
      count: r.count,
      pct: totals.totalMessages === 0 ? 0 : round((r.count / totals.totalMessages) * 100, 1),
    }));
  }

  async daily(query: RawQuery) {
    const w = this.window(query);
    const rows = await this.repository.daily(this.range(w));
    const channels = new Set<string>(['whatsapp', 'web', ...rows.map((r) => r.channel)]);
    const days = new Map<string, Record<string, number>>();
    for (let i = 0; i < w.days; i += 1) {
      const date = new Date(w.start.getTime() + i * DAY_MS).toISOString().slice(0, 10);
      days.set(date, Object.fromEntries([...channels].map((c) => [c, 0])));
    }
    for (const r of rows) {
      const bucket = days.get(r.date);
      if (bucket) bucket[r.channel] = (bucket[r.channel] ?? 0) + r.count;
    }
    return [...days.entries()].map(([date, byChannel]) => ({
      date,
      byChannel,
      total: Object.values(byChannel).reduce((sum, n) => sum + n, 0),
    }));
  }

  private insightWindow(query: RawQuery) {
    const w = this.window(query);
    let medio: string | undefined;
    if (query.medio !== undefined && query.medio !== '') {
      if (typeof query.medio !== 'string' || (query.medio !== UNASSIGNED_MEDIO && !MEDIO_ID.test(query.medio))) {
        throw new ApplicationError('medio is invalid', 400);
      }
      medio = query.medio;
    }
    let condicion: string | undefined;
    if (query.condicion !== undefined && query.condicion !== '') {
      if (typeof query.condicion !== 'string' || query.condicion.length > MAX_TAG_LENGTH || /[\u0000-\u001f]/.test(query.condicion)) {
        throw new ApplicationError('condicion is invalid', 400);
      }
      condicion = query.condicion;
    }
    let feedback: FeedbackFilter | undefined;
    if (query.feedback !== undefined && query.feedback !== '') {
      if (!(FEEDBACK_FILTERS as readonly unknown[]).includes(query.feedback)) {
        throw new ApplicationError(`feedback must be one of ${FEEDBACK_FILTERS.join(', ')}`, 400);
      }
      feedback = query.feedback as FeedbackFilter;
    }
    const current: InsightFilter = { from: w.start, to: w.end, channel: w.channel, medio, condicion, feedback };
    const previous: InsightFilter = { ...current, from: new Date(w.start.getTime() - w.days * DAY_MS), to: w.start };
    const dates = Array.from({ length: w.days }, (_, i) =>
      new Date(w.start.getTime() + i * DAY_MS).toISOString().slice(0, 10),
    );
    return { current, previous, dates };
  }

  async sessions(query: RawQuery) {
    const { current, previous, dates } = this.insightWindow(query);
    const [stats, prevStats, options] = await Promise.all([
      this.repository.sessionStats(current),
      this.repository.sessionStats(previous),
      this.repository.filterOptions({ from: current.from, to: current.to }),
    ]);
    const totals = sessionTotals(stats);
    const prevTotals = sessionTotals(prevStats);
    const daily = new Map(dates.map((date) => [date, 0]));
    const byWeekday = [0, 0, 0, 0, 0, 0, 0];
    for (const g of stats.groups) {
      daily.set(g.date, (daily.get(g.date) ?? 0) + g.sessions);
      const weekday = new Date(`${g.date}T00:00:00.000Z`).getUTCDay();
      byWeekday[weekday] = (byWeekday[weekday] ?? 0) + g.sessions;
    }
    const { total, unique } = stats.users;
    return {
      sessions: { total: totals.sessions, ...compared(totals.sessions, prevTotals.sessions) },
      avgDurationSeconds: {
        value: totals.avgDurationSeconds,
        ...compared(totals.avgDurationSeconds, prevTotals.avgDurationSeconds),
      },
      users: {
        total,
        unique,
        recurrent: total - unique,
        uniquePct: pct(unique, total),
        recurrentPct: pct(total - unique, total),
      },
      byWeekday,
      daily: [...daily.entries()].map(([date, sessions]) => ({ date, sessions })),
      rows: [...stats.groups].sort(byGroupKey).map((g) => ({
        date: g.date,
        channel: g.channel,
        medio: g.medio,
        condiciones: g.condiciones,
        sessions: g.sessions,
        uniquePct: pct(g.uniqueUsers, g.users),
        recurrentPct: pct(g.users - g.uniqueUsers, g.users),
      })),
      options: sortedOptions(options),
    };
  }

  async interactions(query: RawQuery) {
    const { current, previous, dates } = this.insightWindow(query);
    const [groups, prevGroups, stats, prevStats, options] = await Promise.all([
      this.repository.interactionGroups(current),
      this.repository.interactionGroups(previous),
      this.repository.sessionStats(current),
      this.repository.sessionStats(previous),
      this.repository.filterOptions({ from: current.from, to: current.to }),
    ]);
    const daily = new Map(dates.map((date) => [date, { interactions: 0, answered: 0 }]));
    let total = 0;
    let answered = 0;
    for (const g of groups) {
      total += g.interactions;
      answered += g.answered;
      const day = daily.get(g.date);
      if (day) {
        day.interactions += g.interactions;
        day.answered += g.answered;
      }
    }
    const prevTotal = prevGroups.reduce((sum, g) => sum + g.interactions, 0);
    const sessions = sessionTotals(stats).sessions;
    const startedIn = new Map(stats.groups.map((g) => [groupKey(g), g]));
    return {
      interactions: { total, ...compared(total, prevTotal) },
      answered: { count: answered, pct: pct(answered, total) },
      sessions: { total: sessions, ...compared(sessions, sessionTotals(prevStats).sessions) },
      daily: [...daily.entries()].map(([date, d]) => ({ date, ...d, unanswered: d.interactions - d.answered })),
      rows: [...groups].sort(byGroupKey).map((g) => ({
        date: g.date,
        channel: g.channel,
        medio: g.medio,
        condiciones: g.condiciones,
        interactions: g.interactions,
        answered: g.answered,
        answeredPct: pct(g.answered, g.interactions),
        unanswered: g.interactions - g.answered,
        unansweredPct: pct(g.interactions - g.answered, g.interactions),
        feedback: sessionFeedback(startedIn.get(groupKey(g))),
      })),
      options: sortedOptions(options),
    };
  }

  topIntents(query: RawQuery) {
    const w = this.window(query);
    return this.repository.topIntents(this.range(w), this.limit(query, 10));
  }
}
