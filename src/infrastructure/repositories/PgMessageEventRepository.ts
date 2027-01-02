import type { Pool } from 'pg';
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
  SessionGroupRow,
  SessionStats,
} from '../../domain/repositories/MessageEventRepository';
import {
  FEEDBACK_MAX_AGE_MS,
  SESSION_INACTIVITY_MS,
  SESSION_LOOKAHEAD_MS,
  SESSION_LOOKBACK_MS,
} from '../../domain/sessions';
import { handoffSourceKey, medioFilter } from './pgFilters';

const COLUMNS = [
  'source_id',
  'schema_version',
  'occurred_at',
  'channel',
  'channel_name',
  'source_key',
  'anonymous',
  'reply_key',
  'conversation_id',
  'intent',
  'matched',
  'tags',
  'routed_step',
  'outcome',
  'node_red_status',
  'duration_ms',
] as const;

/** `$1`/`$2` = half-open UTC range, `$3` = optional channel (NULL = all). */
const WHERE = `occurred_at >= $1 AND occurred_at < $2 AND ($3::text IS NULL OR channel = $3)`;
const params = (range: EventRange): unknown[] => [range.from, range.to, range.channel ?? null];

/**
 * CTEs ending in `sessions` (one row per session, with its rating or NULL) and `numbered` (one row
 * per event, with its session). $1/$2 = scan bounds, $3 = channel, $4 = inactivity (s).
 * A session belongs to one source key, hence to one medio. An event without a user id is a session
 * of its own (partitioned by row id) and identifies nobody. A rating is attached to the latest
 * message at or before its anchor (see migration 009); the latest rating of a session wins.
 * Advisor requests and human messages have no id: they keep a session going but never open one (a
 * session needs a bot event), and a session holding a request is `transferred`.
 */
const SESSION_CTES = `events AS (
         SELECT id, occurred_at, channel, source_key, conversation_id, anonymous,
                CASE WHEN anonymous THEN 'anonymous:' || id ELSE conversation_id END AS session_key,
                false AS requested
           FROM message_events
          WHERE ${WHERE}
          UNION ALL
         SELECT NULL, h.occurred_at, h.channel, ${handoffSourceKey('h')}, h.conversation_id, false,
                h.conversation_id, h.requested
           FROM (
                SELECT occurred_at, channel, source_key, conversation_id, false AS requested
                  FROM handoff_messages
                 WHERE ${WHERE}
                 UNION ALL
                SELECT occurred_at, channel, source_key, conversation_id, true
                  FROM handoff_events
                 WHERE type = 'requested' AND ${WHERE}
           ) h
       ),
       gaps AS (
         SELECT *,
                lag(occurred_at) OVER (PARTITION BY channel, source_key, session_key ORDER BY occurred_at, id) AS previous_at
           FROM events
       ),
       numbered AS (
         SELECT *,
                count(*) FILTER (WHERE previous_at IS NULL OR occurred_at - previous_at >= make_interval(secs => $4))
                  OVER (PARTITION BY channel, source_key, session_key ORDER BY occurred_at, id) AS session_no
           FROM gaps
       ),
       rated_events AS (
         SELECT DISTINCT ON (e.id) e.id, f.rating, f.rated_at
           FROM session_feedback f
          CROSS JOIN LATERAL (
                SELECT me.id
                  FROM message_events me
                 WHERE me.conversation_id = f.conversation_id
                   AND me.channel = f.channel
                   AND me.source_key = f.source_key
                   AND NOT me.anonymous
                   AND me.occurred_at <= f.anchor_at
                   AND me.occurred_at > f.anchor_at - make_interval(secs => ${FEEDBACK_MAX_AGE_MS / 1000})
                 ORDER BY me.occurred_at DESC, me.id DESC
                 LIMIT 1
          ) e
          WHERE f.anchor_at >= $1
            AND f.anchor_at < $2::timestamptz + make_interval(secs => ${FEEDBACK_MAX_AGE_MS / 1000})
          ORDER BY e.id, f.rated_at DESC
       ),
       sessions AS (
         SELECT n.channel,
                n.source_key,
                n.session_key,
                n.session_no,
                n.conversation_id,
                n.anonymous,
                min(n.occurred_at) AS started_at,
                extract(epoch FROM max(n.occurred_at) - min(n.occurred_at)) * 1000 AS duration_ms,
                (array_agg(f.rating ORDER BY f.rated_at DESC) FILTER (WHERE f.rating IS NOT NULL))[1] AS rating,
                bool_or(n.requested) AS transferred
           FROM numbered n
           LEFT JOIN rated_events f ON f.id = n.id
          GROUP BY n.channel, n.source_key, n.session_key, n.session_no, n.conversation_id, n.anonymous
         HAVING count(n.id) > 0
       )`;

const scanParams = (filter: InsightFilter): unknown[] => [
  new Date(filter.from.getTime() - SESSION_LOOKBACK_MS),
  new Date(filter.to.getTime() + SESSION_LOOKAHEAD_MS),
  filter.channel ?? null,
  SESSION_INACTIVITY_MS / 1000,
];

/** What a newer attempt of the same inbound message replaces. */
const ATTEMPT_COLUMNS = COLUMNS.filter((c) => c !== 'source_id' && c !== 'reply_key');

export class PgMessageEventRepository implements MessageEventRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async insertMany(events: NewMessageEvent[]): Promise<number> {
    const untracked: NewMessageEvent[] = [];
    // One row per replyKey and statement: ON CONFLICT DO UPDATE cannot touch a row twice.
    const latest = new Map<string, NewMessageEvent>();
    for (const event of events) {
      if (event.replyKey === null) {
        untracked.push(event);
        continue;
      }
      const seen = latest.get(event.replyKey);
      if (!seen || seen.occurredAt < event.occurredAt) latest.set(event.replyKey, event);
    }
    return (
      (await this.insert(untracked, 'ON CONFLICT (source_id) DO NOTHING')) +
      (await this.insert(
        await this.withoutUntrackedCopies([...latest.values()]),
        `ON CONFLICT (reply_key) WHERE reply_key IS NOT NULL DO UPDATE
           SET ${ATTEMPT_COLUMNS.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}
           WHERE message_events.occurred_at < EXCLUDED.occurred_at`
      ))
    );
  }

  /**
   * Drops events already stored without a reply key (by the previous version, during a rolling
   * deploy): they would violate the source_id constraint, which the reply_key upsert does not arbitrate.
   */
  private async withoutUntrackedCopies(events: NewMessageEvent[]): Promise<NewMessageEvent[]> {
    if (events.length === 0) return events;
    const { rows } = await this.pool.query<{ source_id: string }>(
      'SELECT source_id FROM message_events WHERE source_id = ANY($1::text[]) AND reply_key IS NULL',
      [events.map((e) => e.sourceId)]
    );
    const stored = new Set(rows.map((r) => r.source_id));
    return events.filter((e) => !stored.has(e.sourceId));
  }

  async insertReplies(replies: NewReply[]): Promise<number> {
    if (replies.length === 0) return 0;
    const result = await this.pool.query(
      `INSERT INTO message_replies (reply_key, delivered_at)
       SELECT * FROM unnest($1::text[], $2::timestamptz[])
       ON CONFLICT (reply_key) DO NOTHING`,
      [replies.map((r) => r.replyKey), replies.map((r) => r.deliveredAt)]
    );
    return result.rowCount ?? 0;
  }

  async insertFeedback(ratings: NewFeedback[]): Promise<number> {
    if (ratings.length === 0) return 0;
    const result = await this.pool.query(
      `INSERT INTO session_feedback (feedback_key, channel, source_key, conversation_id, rating, anchor_at, rated_at)
       SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::timestamptz[])
       ON CONFLICT (feedback_key) DO NOTHING`,
      [
        ratings.map((r) => r.feedbackKey),
        ratings.map((r) => r.channel),
        ratings.map((r) => r.sourceKey),
        ratings.map((r) => r.conversationId),
        ratings.map((r) => r.rating),
        ratings.map((r) => r.anchorAt),
        ratings.map((r) => r.ratedAt),
      ]
    );
    return result.rowCount ?? 0;
  }

  private async insert(events: NewMessageEvent[], onConflict: string): Promise<number> {
    if (events.length === 0) return 0;
    const values: unknown[] = [];
    const rows = events.map((e, row) => {
      values.push(
        e.sourceId,
        e.schemaVersion,
        e.occurredAt,
        e.channel,
        e.channelName,
        e.sourceKey,
        e.anonymous,
        e.replyKey,
        e.conversationId,
        e.intent,
        e.matched,
        e.tags,
        e.routedStep,
        e.outcome,
        e.nodeRedStatus,
        e.durationMs
      );
      return `(${COLUMNS.map((_, col) => `$${row * COLUMNS.length + col + 1}`).join(', ')})`;
    });
    const result = await this.pool.query(
      `INSERT INTO message_events (${COLUMNS.join(', ')}) VALUES ${rows.join(', ')}
       ${onConflict}`,
      values
    );
    return result.rowCount ?? 0;
  }

  async totals(range: EventRange): Promise<EventTotals> {
    const result = await this.pool.query<{ total: number; conversations: number; matched: number; errors: number }>(
      `SELECT count(*)::int AS total,
              (count(DISTINCT conversation_id) FILTER (WHERE NOT anonymous))::int AS conversations,
              (count(*) FILTER (WHERE matched))::int AS matched,
              (count(*) FILTER (WHERE outcome = 'error'))::int AS errors
         FROM message_events
        WHERE ${WHERE}`,
      params(range)
    );
    const row = result.rows[0];
    return {
      totalMessages: row?.total ?? 0,
      uniqueConversations: row?.conversations ?? 0,
      matchedMessages: row?.matched ?? 0,
      errorMessages: row?.errors ?? 0,
    };
  }

  /** The channel filter is deliberately not applied: the breakdown always compares all channels. */
  async byChannel(range: EventRange): Promise<ChannelRow[]> {
    const result = await this.pool.query<{
      channel: string;
      channel_name: string | null;
      messages: number;
      conversations: number;
    }>(
      `SELECT channel,
              (array_agg(channel_name ORDER BY occurred_at DESC) FILTER (WHERE channel_name IS NOT NULL))[1] AS channel_name,
              count(*)::int AS messages,
              (count(DISTINCT conversation_id) FILTER (WHERE NOT anonymous))::int AS conversations
         FROM message_events
        WHERE occurred_at >= $1 AND occurred_at < $2
        GROUP BY channel
        ORDER BY messages DESC, channel ASC`,
      [range.from, range.to]
    );
    return result.rows.map((r) => ({
      channel: r.channel,
      channelName: r.channel_name,
      messages: r.messages,
      conversations: r.conversations,
    }));
  }

  async topTags(range: EventRange, limit: number): Promise<{ tag: string; count: number }[]> {
    const result = await this.pool.query<{ tag: string; count: number }>(
      `SELECT tag, count(*)::int AS count
         FROM message_events, unnest(tags) AS tag
        WHERE ${WHERE}
        GROUP BY tag
        ORDER BY count DESC, tag ASC
        LIMIT $4`,
      [...params(range), limit]
    );
    return result.rows.map((r) => ({ tag: r.tag, count: r.count }));
  }

  async daily(range: EventRange): Promise<DailyRow[]> {
    const result = await this.pool.query<{ day: string; channel: string; count: number }>(
      `SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
              channel,
              count(*)::int AS count
         FROM message_events
        WHERE ${WHERE}
        GROUP BY day, channel
        ORDER BY day ASC, channel ASC`,
      params(range)
    );
    return result.rows.map((r) => ({ date: r.day, channel: r.channel, count: r.count }));
  }

  async sessionStats(filter: InsightFilter): Promise<SessionStats> {
    // $1-$4 = see SESSION_CTES, $5/$6 = the range a session must start in, $7 = medio filter,
    // $8 = condicion filter, $9 = feedback filter.
    const result = await this.pool.query<{ groups: SessionGroupRow[]; users: number; unique_users: number }>(
      `WITH ${SESSION_CTES},
       matching AS (
         SELECT s.*, m.name AS medio, coalesce(m.tags, '{}') AS condiciones
           FROM sessions s
           LEFT JOIN medios m ON m.channel = s.channel AND m.source_key = s.source_key
          WHERE s.started_at >= $5 AND s.started_at < $6 AND ${medioFilter('$7', '$8')}
            AND ($9::text IS NULL OR coalesce(s.rating, 'none') = $9)
       ),
       per_group_user AS (
         SELECT to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date, channel, medio, condiciones,
                conversation_id, anonymous,
                count(*) AS sessions, sum(duration_ms) AS duration_ms,
                count(*) FILTER (WHERE rating = 'positive') AS positive,
                count(*) FILTER (WHERE rating = 'negative') AS negative,
                count(*) FILTER (WHERE transferred) AS transferred
           FROM matching
          GROUP BY 1, 2, 3, 4, 5, 6
       ),
       groups AS (
         SELECT date, channel, medio, condiciones,
                sum(sessions)::int AS sessions,
                coalesce(sum(sessions) FILTER (WHERE anonymous), 0)::int AS "anonymousSessions",
                sum(duration_ms)::float8 AS "durationMs",
                sum(positive)::int AS positive,
                sum(negative)::int AS negative,
                sum(transferred)::int AS "transferredSessions",
                (count(*) FILTER (WHERE NOT anonymous))::int AS users,
                (count(*) FILTER (WHERE NOT anonymous AND sessions = 1))::int AS "uniqueUsers"
           FROM per_group_user
          GROUP BY date, channel, medio, condiciones
       ),
       per_user AS (
         SELECT count(*) AS sessions FROM matching WHERE NOT anonymous GROUP BY conversation_id
       )
       SELECT coalesce((SELECT json_agg(groups) FROM groups), '[]'::json) AS groups,
              (SELECT count(*)::int FROM per_user) AS users,
              (SELECT count(*)::int FROM per_user WHERE sessions = 1) AS unique_users`,
      [...scanParams(filter), filter.from, filter.to, filter.medio ?? null, filter.condicion ?? null, filter.feedback ?? null]
    );
    const row = result.rows[0];
    return {
      groups: row?.groups ?? [],
      users: { total: row?.users ?? 0, unique: row?.unique_users ?? 0 },
    };
  }

  async interactionGroups(filter: InsightFilter): Promise<InteractionGroupRow[]> {
    // Tracked events are answered iff their reply was delivered. The ELSE branch is the SQL form
    // of isAnswered() in domain/sessions.ts.
    const select = `SELECT to_char(e.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
              e.channel,
              m.name AS medio,
              coalesce(m.tags, '{}') AS condiciones,
              count(*)::int AS interactions,
              (count(*) FILTER (WHERE CASE
                 WHEN e.reply_key IS NOT NULL THEN r.reply_key IS NOT NULL
                 ELSE e.outcome = 'ok' OR (e.outcome = 'no_intent' AND e.routed_step IS NOT NULL)
               END))::int AS answered
         FROM message_events e
         LEFT JOIN medios m ON m.channel = e.channel AND m.source_key = e.source_key
         LEFT JOIN message_replies r ON r.reply_key = e.reply_key`;
    if (filter.feedback === undefined) {
      const result = await this.pool.query<InteractionGroupRow>(
        `${select}
        WHERE e.occurred_at >= $1 AND e.occurred_at < $2 AND ($3::text IS NULL OR e.channel = $3)
          AND ${medioFilter('$4', '$5')}
        GROUP BY 1, 2, 3, 4`,
        [...params(filter), filter.medio ?? null, filter.condicion ?? null]
      );
      return result.rows;
    }
    // Filtering by feedback needs the session of each event, so only then are sessions computed.
    const result = await this.pool.query<InteractionGroupRow>(
      `WITH ${SESSION_CTES},
       selected AS (
         SELECT n.id
           FROM numbered n
           JOIN sessions s
             ON s.channel = n.channel AND s.source_key IS NOT DISTINCT FROM n.source_key
            AND s.session_key = n.session_key AND s.session_no = n.session_no
          WHERE coalesce(s.rating, 'none') = $9
       )
       ${select}
         JOIN selected ON selected.id = e.id
        WHERE e.occurred_at >= $5 AND e.occurred_at < $6
          AND ${medioFilter('$7', '$8')}
        GROUP BY 1, 2, 3, 4`,
      [...scanParams(filter), filter.from, filter.to, filter.medio ?? null, filter.condicion ?? null, filter.feedback]
    );
    return result.rows;
  }

  async filterOptions(range: EventRange): Promise<FilterOptions> {
    const result = await this.pool.query<{ channel: string; id: string | null; name: string | null; tags: string[] | null }>(
      `SELECT DISTINCT e.channel, m.id::text AS id, m.name, m.tags
         FROM message_events e
         LEFT JOIN medios m ON m.channel = e.channel AND m.source_key = e.source_key
        WHERE e.occurred_at >= $1 AND e.occurred_at < $2`,
      [range.from, range.to]
    );
    const medios = new Map<string, string>();
    for (const row of result.rows) if (row.id !== null && row.name !== null) medios.set(row.id, row.name);
    return {
      channels: [...new Set(result.rows.map((r) => r.channel))],
      medios: [...medios].map(([id, name]) => ({ id, name })),
      condiciones: [...new Set(result.rows.flatMap((r) => r.tags ?? []))],
    };
  }

  async topIntents(range: EventRange, limit: number): Promise<{ intent: string; count: number }[]> {
    const result = await this.pool.query<{ intent: string; count: number }>(
      `SELECT intent, count(*)::int AS count
         FROM message_events
        WHERE ${WHERE} AND intent IS NOT NULL
        GROUP BY intent
        ORDER BY count DESC, intent ASC
        LIMIT $4`,
      [...params(range), limit]
    );
    return result.rows.map((r) => ({ intent: r.intent, count: r.count }));
  }
}
