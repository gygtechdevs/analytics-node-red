export type HandoffRejectionReason = 'out_of_hours' | 'unavailable';
export type HandoffAssignmentMode = 'manual' | 'auto';
export type HandoffSender = 'client' | 'advisor';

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
    | { type: 'closed'; handoffId: string }
    | { type: 'expired'; handoffId: string }
  );

/** One message exchanged while an advisor controlled the conversation. No content. */
export interface NewHandoffMessage extends HandoffEventBase, HandoffOrigin {
  messageKey: string;
  sender: HandoffSender;
}

export interface HandoffRepository {
  /** Inserts new facts, ignoring sourceIds already stored. Returns how many were inserted. */
  insertEvents(events: NewHandoffEvent[]): Promise<number>;
  /** Inserts new messages, ignoring messageKeys or sourceIds already stored. */
  insertMessages(messages: NewHandoffMessage[]): Promise<number>;
}
