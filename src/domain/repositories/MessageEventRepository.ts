export type EventOutcome = 'ok' | 'no_intent' | 'error';

/**
 * One routed message. Privacy: no message text and no phone number. `conversationId` is a salted
 * SHA-256 hash computed by the gateway, usable only to count distinct conversations.
 */
export interface NewMessageEvent {
  /** Idempotency key (envelope eventId, or the stream entry id for legacy entries). */
  sourceId: string;
  schemaVersion: number;
  occurredAt: Date;
  channel: string;
  channelName: string | null;
  /** Stable id of the medio's source (business account id / widget id), or null. */
  sourceKey: string | null;
  /** The caller sent no user id: `conversationId` identifies nobody. */
  anonymous: boolean;
  /** Salted hash of the inbound message when reply delivery is tracked, or null. */
  replyKey: string | null;
  conversationId: string;
  intent: string | null;
  matched: boolean;
  tags: string[];
  routedStep: string | null;
  outcome: EventOutcome;
  nodeRedStatus: number | null;
  durationMs: number | null;
}

/** `from` inclusive, `to` exclusive (UTC instants). */
export interface EventRange {
  from: Date;
  to: Date;
  channel?: string | undefined;
}

export interface EventTotals {
  totalMessages: number;
  uniqueConversations: number;
  matchedMessages: number;
  errorMessages: number;
}

export interface ChannelRow {
  channel: string;
  channelName: string | null;
  messages: number;
  conversations: number;
}

export interface DailyRow {
  /** UTC day, YYYY-MM-DD. */
  date: string;
  channel: string;
  count: number;
}

/** A flow reply to one tracked inbound message was delivered. */
export interface NewReply {
  replyKey: string;
  deliveredAt: Date;
}

export type Rating = 'positive' | 'negative';

/** One end-of-session rating, see migration 009 for how it is attributed to a session. */
export interface NewFeedback {
  /** Idempotency key chosen by the producer. */
  feedbackKey: string;
  channel: string;
  sourceKey: string;
  conversationId: string;
  rating: Rating;
  /** An instant after the last message of the rated session. */
  anchorAt: Date;
  ratedAt: Date;
}

/** `feedback` filter values: a rating, or sessions without one. */
export const FEEDBACK_FILTERS = ['positive', 'negative', 'none'] as const;
export type FeedbackFilter = (typeof FEEDBACK_FILTERS)[number];

/** `medio` filter value for events that match no medio. */
export const UNASSIGNED_MEDIO = 'unassigned';

/**
 * A range plus the optional `medio` (id or `unassigned`), `condicion` (medio tag) and `feedback`
 * (rating of the session, or of the session an event belongs to) filters.
 */
export interface InsightFilter extends EventRange {
  medio?: string | undefined;
  condicion?: string | undefined;
  feedback?: FeedbackFilter | undefined;
}

/** Sessions that started on one UTC day, on one channel and medio (both from their first event). */
export interface SessionGroupRow {
  /** UTC day, YYYY-MM-DD. */
  date: string;
  channel: string;
  medio: string | null;
  condiciones: string[];
  sessions: number;
  /** Sessions of traffic without a user id (one per event). Included in `sessions`. */
  anonymousSessions: number;
  /** Sum of (last event - first event) over the group's sessions. */
  durationMs: number;
  /** Distinct identified conversations with a session in the group. */
  users: number;
  /** Conversations with exactly one session in the group. */
  uniqueUsers: number;
  /** Sessions of the group rated positive / negative. The rest have no feedback. */
  positive: number;
  negative: number;
  /** Sessions of the group with at least one accepted advisor request. */
  transferredSessions: number;
}

export interface SessionStats {
  groups: SessionGroupRow[];
  /** Over every identified session matching the filter: distinct conversations, and those with exactly one session. */
  users: { total: number; unique: number };
}

export interface InteractionGroupRow {
  /** UTC day, YYYY-MM-DD. */
  date: string;
  channel: string;
  medio: string | null;
  condiciones: string[];
  interactions: number;
  answered: number;
}

export interface FilterOptions {
  channels: string[];
  medios: { id: string; name: string }[];
  condiciones: string[];
}

export interface MessageEventRepository {
  /**
   * Inserts new events, ignoring sourceIds already stored. Events sharing a replyKey (retries of one
   * inbound message) are one row holding the latest attempt. Returns how many rows were written.
   */
  insertMany(events: NewMessageEvent[]): Promise<number>;
  /** Stores delivered replies, ignoring keys already stored. Returns how many were inserted. */
  insertReplies(replies: NewReply[]): Promise<number>;
  /** Stores ratings, ignoring feedbackKeys already stored. Returns how many were inserted. */
  insertFeedback(ratings: NewFeedback[]): Promise<number>;
  /** Sessions STARTED in [from, to), see domain/sessions.ts. Unordered. */
  sessionStats(filter: InsightFilter): Promise<SessionStats>;
  /** Events in [from, to) by day, channel and medio. Unordered. */
  interactionGroups(filter: InsightFilter): Promise<InteractionGroupRow[]>;
  /** Distinct channels and non-null medios with events in [from, to). Unordered; ignores `range.channel`. */
  filterOptions(range: EventRange): Promise<FilterOptions>;
  totals(range: EventRange): Promise<EventTotals>;
  byChannel(range: EventRange): Promise<ChannelRow[]>;
  topTags(range: EventRange, limit: number): Promise<{ tag: string; count: number }[]>;
  daily(range: EventRange): Promise<DailyRow[]>;
  topIntents(range: EventRange, limit: number): Promise<{ intent: string; count: number }[]>;
}
