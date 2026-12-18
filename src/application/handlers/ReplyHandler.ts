import type { Envelope } from '../../domain/envelope';
import type { MessageEventRepository, NewReply } from '../../domain/repositories/MessageEventRepository';
import type { EventHandler, HandlerOutcome, HandlerResult } from './EventHandler';
import { HASH_PATTERN } from './RoutedHandler';

/** `message.reply` v1: a flow reply to one inbound message was delivered. Idempotent by replyKey. */
export class ReplyHandler implements EventHandler {
  constructor(
    private readonly repository: MessageEventRepository,
    private readonly now: () => Date
  ) {}

  async handle(envelopes: Envelope[]): Promise<HandlerResult> {
    const outcomes: HandlerOutcome[] = [];
    const replies: NewReply[] = [];
    for (const { payload } of envelopes) {
      const { replyKey, occurredAt } = payload;
      if (typeof replyKey !== 'string' || !HASH_PATTERN.test(replyKey)) {
        outcomes.push({ outcome: 'dead', reason: 'replyKey must be a 64-char lowercase hex hash' });
        continue;
      }
      let deliveredAt = this.now();
      if (occurredAt !== undefined && occurredAt !== null) {
        deliveredAt = typeof occurredAt === 'string' ? new Date(occurredAt) : new Date(Number.NaN);
        if (Number.isNaN(deliveredAt.getTime())) {
          outcomes.push({ outcome: 'dead', reason: 'occurredAt must be an ISO-8601 date' });
          continue;
        }
      }
      replies.push({ replyKey, deliveredAt });
      outcomes.push({ outcome: 'ack' });
    }
    const inserted = await this.repository.insertReplies(replies);
    return { outcomes, inserted };
  }
}
