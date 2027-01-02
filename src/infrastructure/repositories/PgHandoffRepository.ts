import type { Pool } from 'pg';
import { RECONTACT_WINDOW_MS } from '../../domain/handoffs';
import type {
  HandoffEpisode,
  HandoffFilter,
  HandoffRejection,
  HandoffRepository,
  HandoffSender,
  NewHandoffEvent,
  NewHandoffMessage,
} from '../../domain/repositories/HandoffRepository';
import { handoffSourceKey, medioFilter } from './pgFilters';

/** `$1`/`$2` = half-open UTC range, `$3` = channel, `$4` = medio, `$5` = condicion (NULL = all). */
const filterParams = (f: HandoffFilter): unknown[] => [
  f.from,
  f.to,
  f.channel ?? null,
  f.medio ?? null,
  f.condicion ?? null,
];
const IN_RANGE = `h.occurred_at >= $1 AND h.occurred_at < $2 AND ($3::text IS NULL OR h.channel = $3)`;
const MEDIO_JOIN = `LEFT JOIN medios m ON m.channel = h.channel AND m.source_key = ${handoffSourceKey('h')}`;
const FILTERED = `${MEDIO_JOIN}
  WHERE ${IN_RANGE} AND ${medioFilter('$4', '$5')}`;

/**
 * `chain` walks the transfers from every selected request (UNION stops a cycle). Each fact of an
 * episode is its earliest event of that type; a close or expiry with a `reason` (Live unavailable) is
 * only flagged.
 */
const EPISODES = `WITH RECURSIVE roots AS (
    SELECT DISTINCT ON (h.handoff_id) h.handoff_id, h.occurred_at, h.channel, h.conversation_id, h.group_id, h.intent
      FROM handoff_events h
      ${FILTERED} AND h.type = 'requested'
     ORDER BY h.handoff_id, h.occurred_at, h.id
  ),
  chain AS (
    SELECT handoff_id, handoff_id AS root_id, occurred_at AS started_at, group_id, false AS is_transfer
      FROM roots
     UNION
    SELECT t.new_handoff_id, c.root_id, t.occurred_at, t.group_id, true
      FROM chain c
      JOIN handoff_events t ON t.type = 'transferred' AND t.handoff_id = c.handoff_id
  )
  SELECT c.is_transfer AS "isTransfer", c.started_at AS "startedAt", c.group_id AS "groupId", r.intent,
         f."assignedAt", f."firstResponseAt", f."closedAt", f."transferredAt", f."expiredAt",
         f."liveUnavailableClosed", f."liveUnavailableExpired",
         EXISTS (
           SELECT 1
             FROM handoff_events again
            WHERE again.conversation_id = r.conversation_id
              AND again.channel = r.channel
              AND again.type IN ('requested', 'rejected')
              AND again.occurred_at > f."closedAt"
              AND again.occurred_at <= f."closedAt" + make_interval(secs => ${RECONTACT_WINDOW_MS / 1000})
         ) AS recontacted
    FROM chain c
    JOIN roots r ON r.handoff_id = c.root_id
   CROSS JOIN LATERAL (
         SELECT min(occurred_at) FILTER (WHERE type = 'assigned') AS "assignedAt",
                min(occurred_at) FILTER (WHERE type = 'first_response') AS "firstResponseAt",
                min(occurred_at) FILTER (WHERE type = 'closed' AND reason IS NULL) AS "closedAt",
                min(occurred_at) FILTER (WHERE type = 'transferred') AS "transferredAt",
                min(occurred_at) FILTER (WHERE type = 'expired' AND reason IS NULL) AS "expiredAt",
                coalesce(bool_or(type = 'closed' AND reason IS NOT NULL), false) AS "liveUnavailableClosed",
                coalesce(bool_or(type = 'expired' AND reason IS NOT NULL), false) AS "liveUnavailableExpired"
           FROM handoff_events
          WHERE handoff_id = c.handoff_id
   ) f`;

const EVENT_COLUMNS = [
  'source_id',
  'type',
  'occurred_at',
  'handoff_id',
  'new_handoff_id',
  'request_id',
  'channel',
  'source_key',
  'conversation_id',
  'derivation_id',
  'group_id',
  'intent',
  'tags',
  'reason',
  'advisor_key',
  'mode',
] as const;

/** Flat view of the event union: a column the type does not have is NULL. */
type FlatEvent = Partial<{
  handoffId: string;
  newHandoffId: string;
  requestId: string;
  channel: string;
  sourceKey: string | null;
  conversationId: string;
  derivationId: string | null;
  groupId: string | null;
  intent: string | null;
  tags: string[];
  reason: string;
  advisorKey: string;
  mode: string;
}>;

const eventValues = (event: NewHandoffEvent): unknown[] => {
  const e = event as FlatEvent;
  return [
    event.sourceId,
    event.type,
    event.occurredAt,
    e.handoffId ?? null,
    e.newHandoffId ?? null,
    e.requestId ?? null,
    e.channel ?? null,
    e.sourceKey ?? null,
    e.conversationId ?? null,
    e.derivationId ?? null,
    e.groupId ?? null,
    e.intent ?? null,
    e.tags ?? [],
    e.reason ?? null,
    e.advisorKey ?? null,
    e.mode ?? null,
  ];
};

export class PgHandoffRepository implements HandoffRepository {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async episodes(filter: HandoffFilter): Promise<HandoffEpisode[]> {
    return (await this.pool.query<HandoffEpisode>(EPISODES, filterParams(filter))).rows;
  }

  async rejections(filter: HandoffFilter): Promise<HandoffRejection[]> {
    const result = await this.pool.query<HandoffRejection>(
      `SELECT h.occurred_at AS "occurredAt", h.reason
         FROM handoff_events h
         ${FILTERED} AND h.type = 'rejected'`,
      filterParams(filter),
    );
    return result.rows;
  }

  async messageCounts(filter: HandoffFilter): Promise<Record<HandoffSender, number>> {
    const result = await this.pool.query<Record<HandoffSender, number>>(
      `SELECT (count(*) FILTER (WHERE h.sender = 'client'))::int AS client,
              (count(*) FILTER (WHERE h.sender = 'advisor'))::int AS advisor
         FROM handoff_messages h
         ${FILTERED}`,
      filterParams(filter),
    );
    return result.rows[0] ?? { client: 0, advisor: 0 };
  }

  insertEvents(events: NewHandoffEvent[]): Promise<number> {
    return this.insert('handoff_events', EVENT_COLUMNS, events.map(eventValues));
  }

  insertMessages(messages: NewHandoffMessage[]): Promise<number> {
    return this.insert(
      'handoff_messages',
      ['message_key', 'source_id', 'occurred_at', 'channel', 'source_key', 'conversation_id', 'sender'],
      messages.map((m) => [m.messageKey, m.sourceId, m.occurredAt, m.channel, m.sourceKey, m.conversationId, m.sender]),
    );
  }

  private async insert(table: string, columns: readonly string[], rows: unknown[][]): Promise<number> {
    if (rows.length === 0) return 0;
    const tuples = rows.map(
      (_, row) => `(${columns.map((_c, col) => `$${row * columns.length + col + 1}`).join(', ')})`,
    );
    const result = await this.pool.query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`,
      rows.flat(),
    );
    return result.rowCount ?? 0;
  }
}
