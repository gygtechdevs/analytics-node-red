import { HANDOFF_TIME_ZONE, percentile } from '../../domain/handoffs';
import type { HandoffEpisode, HandoffRejection, HandoffRepository } from '../../domain/repositories/HandoffRepository';
import { parseInsightWindow, type RawQuery } from '../insightQuery';

const hourFormat = new Intl.DateTimeFormat('en-US', { timeZone: HANDOFF_TIME_ZONE, hour: '2-digit', hourCycle: 'h23' });
const localHour = (date: Date): number => Number(hourFormat.format(date));

/** Whole seconds between both instants of every episode that has them; clock skew counts as zero. */
const seconds = (episodes: HandoffEpisode[], span: (e: HandoffEpisode) => [Date | null, Date | null]) => {
  const values = episodes.flatMap((e) => {
    const [from, to] = span(e);
    return from && to ? [Math.max(0, (to.getTime() - from.getTime()) / 1000)] : [];
  });
  const at = (fraction: number): number | null => {
    const value = percentile(values, fraction);
    return value === null ? null : Math.round(value);
  };
  return { p50: at(0.5), p90: at(0.9) };
};

const waitingToAssign = (episodes: HandoffEpisode[]) => seconds(episodes, (e) => [e.startedAt, e.assignedAt]);

const outcomes = (episodes: HandoffEpisode[]) => ({
  assigned: episodes.filter((e) => e.assignedAt).length,
  closed: episodes.filter((e) => e.closedAt).length,
  expired: episodes.filter((e) => e.expiredAt).length,
});

const groupBy = <K>(episodes: HandoffEpisode[], key: (e: HandoffEpisode) => K): [K, HandoffEpisode[]][] => {
  const groups = new Map<K, HandoffEpisode[]>();
  for (const episode of episodes) groups.set(key(episode), [...(groups.get(key(episode)) ?? []), episode]);
  return [...groups];
};

/** Busiest first; ties by name, without a name last. */
const byVolume = (a: [number, string | null], b: [number, string | null]): number =>
  b[0] - a[0] || (a[1] === b[1] ? 0 : a[1] === null ? 1 : b[1] === null ? -1 : a[1] < b[1] ? -1 : 1);

const requests = (episodes: HandoffEpisode[]) => episodes.filter((e) => !e.isTransfer);

const byIntent = (episodes: HandoffEpisode[]) =>
  groupBy(episodes, (e) => e.intent)
    .map(([intent, own]) => ({
      intent,
      requested: requests(own).length,
      ...outcomes(own),
      transfers: own.length - requests(own).length,
    }))
    .sort((a, b) => byVolume([a.requested, a.intent], [b.requested, b.intent]));

const byGroup = (episodes: HandoffEpisode[]) =>
  groupBy(episodes, (e) => e.groupId)
    .map(([groupId, own]) => ({
      groupId,
      requested: requests(own).length,
      transfersIn: own.length - requests(own).length,
      ...outcomes(own),
      waitingToAssign: waitingToAssign(own),
    }))
    .sort((a, b) => byVolume([a.requested + a.transfersIn, a.groupId], [b.requested + b.transfersIn, b.groupId]));

const byHour = (episodes: HandoffEpisode[], rejections: HandoffRejection[]) => {
  const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, requested: 0, rejected: 0 }));
  for (const episode of requests(episodes)) hours[localHour(episode.startedAt)]!.requested += 1;
  for (const rejection of rejections) hours[localHour(rejection.occurredAt)]!.rejected += 1;
  return hours;
};

/**
 * Advisor handoffs. The unit is the episode: every figure but `requested` and `rejected` counts
 * episodes, including the ones created by a transfer.
 */
export class HandoffUseCases {
  constructor(
    private readonly repository: HandoffRepository,
    private readonly now: () => Date,
  ) {}

  async summary(query: RawQuery) {
    const { feedback: _ignored, ...filter } = parseInsightWindow(query, this.now()).current;
    const [episodes, rejections, messages] = await Promise.all([
      this.repository.episodes(filter),
      this.repository.rejections(filter),
      this.repository.messageCounts(filter),
    ]);
    const { assigned, closed, expired } = outcomes(episodes);
    const rejected = (reason: HandoffRejection['reason']) => rejections.filter((r) => r.reason === reason).length;
    return {
      totals: {
        requested: requests(episodes).length,
        rejected: {
          total: rejections.length,
          out_of_hours: rejected('out_of_hours'),
          unavailable: rejected('unavailable'),
        },
        assigned,
        firstResponded: episodes.filter((e) => e.firstResponseAt).length,
        closed,
        expired,
        transfers: episodes.length - requests(episodes).length,
        waitingToAssign: waitingToAssign(episodes),
        firstResponse: seconds(episodes, (e) => [e.assignedAt, e.firstResponseAt]),
        handlingTime: seconds(episodes, (e) => [e.assignedAt, e.closedAt ?? e.transferredAt]),
        advisorMessages: messages.advisor,
        clientMessages: messages.client,
        recontact24h: episodes.filter((e) => e.recontacted).length,
        liveUnavailable: {
          closed: episodes.filter((e) => e.liveUnavailableClosed).length,
          expired: episodes.filter((e) => e.liveUnavailableExpired).length,
        },
      },
      byIntent: byIntent(episodes),
      byGroup: byGroup(episodes),
      byHour: byHour(episodes, rejections),
    };
  }
}
