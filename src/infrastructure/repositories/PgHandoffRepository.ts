import type { Pool } from 'pg';
import type {
  HandoffRepository,
  NewHandoffEvent,
  NewHandoffMessage,
} from '../../domain/repositories/HandoffRepository';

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
