import type { InsightFilter } from './MessageEventRepository';

export type HandoffRejectionReason = 'out_of_hours' | 'unavailable';
export type HandoffAssignmentMode = 'manual' | 'auto';
export type HandoffSender = 'client' | 'advisor';
/** Set on a close or expiry forced because the Live service was unavailable; null otherwise. */
export type HandoffInterruption = 'live_unavailable' | null;

interface HandoffEventBase {
  /** Idempotency key (envelope eventId, or the stream entry id). */
  sourceId: string;
  occurredAt: Date;
}

/** Where a request came from. `conversationId` is the gateway's salted hash. */
export interface HandoffOrigin {
  channel: string;
  sourceKey: string | null;
  conversationId: string;
}

/**
 * One fact of a handoff episode (`handoffId`). Privacy: ids only; `advisorKey` is the advisor's
 * opaque id and there is no free text.
 */
export type NewHandoffEvent = HandoffEventBase &
  (
    | (HandoffOrigin & {
        type: 'requested';
        handoffId: string;
        derivationId: string | null;
        groupId: string;
        intent: string | null;
        tags: string[];
      })
    | (HandoffOrigin & { type: 'rejected'; requestId: string; reason: HandoffRejectionReason })
    | {
        type: 'assigned';
        handoffId: string;
        groupId: string | null;
        advisorKey: string;
        mode: HandoffAssignmentMode;
      }
    | { type: 'first_response'; handoffId: string; advisorKey: string }
    | { type: 'transferred'; handoffId: string; newHandoffId: string; groupId: string }
    | { type: 'closed'; handoffId: string; reason: HandoffInterruption }
    | { type: 'expired'; handoffId: string; reason: HandoffInterruption }
  );

/** One message exchanged while an advisor controlled the conversation. No content. */
export interface NewHandoffMessage extends HandoffEventBase, HandoffOrigin {
  messageKey: string;
  sender: HandoffSender;
}

/** A range plus the optional channel, medio and condicion filters. Feedback does not apply. */
export type HandoffFilter = Omit<InsightFilter, 'feedback'>;

/** One episode of a chain that started with an accepted request. */
export interface HandoffEpisode {
  /** Created by a transfer: not a new customer request. */
  isTransfer: boolean;
  /** The request, or the transfer that created the episode. */
  startedAt: Date;
  groupId: string;
  /** Intent of the request that started the chain. */
  intent: string | null;
  assignedAt: Date | null;
  firstResponseAt: Date | null;
  /** Normal close: finished by the advisor. */
  closedAt: Date | null;
  transferredAt: Date | null;
  /** Normal expiry: queue timeout. */
  expiredAt: Date | null;
  /** Cut short while in service because Live was unavailable. Not in `closedAt`. */
  liveUnavailableClosed: boolean;
  /** Cut short while queued because Live was unavailable. Not in `expiredAt`. */
  liveUnavailableExpired: boolean;
  /** Closed, and the conversation asked for an advisor again within the recontact window. */
  recontacted: boolean;
}

export interface HandoffRejection {
  occurredAt: Date;
  reason: HandoffRejectionReason;
}

export interface HandoffRepository {
  /** Episodes of the chains requested in [from, to), with all their later facts. Unordered. */
  episodes(filter: HandoffFilter): Promise<HandoffEpisode[]>;
  /** Requests rejected in [from, to). Unordered. */
  rejections(filter: HandoffFilter): Promise<HandoffRejection[]>;
  /** Messages exchanged in [from, to) while an advisor controlled the conversation. */
  messageCounts(filter: HandoffFilter): Promise<Record<HandoffSender, number>>;
  /** Inserts new facts, ignoring sourceIds already stored. Returns how many were inserted. */
  insertEvents(events: NewHandoffEvent[]): Promise<number>;
  /** Inserts new messages, ignoring messageKeys or sourceIds already stored. */
  insertMessages(messages: NewHandoffMessage[]): Promise<number>;
}
