import type { Envelope } from '../../domain/envelope';
import type { MessageEventRepository, NewFeedback } from '../../domain/repositories/MessageEventRepository';
import { isValidSourceKey } from '../../domain/sourceKey';
import type { EventHandler, HandlerOutcome, HandlerResult } from './EventHandler';
import { CHANNEL_PATTERN, HASH_PATTERN } from './RoutedHandler';

type Parsed = { ok: true; feedback: NewFeedback } | { ok: false; reason: string };

function parseInstant(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseFeedback(p: Record<string, unknown>): Parsed {
  const fail = (reason: string): Parsed => ({ ok: false, reason });
  const { feedbackKey, channel, sourceKey, conversationId, rating } = p;
  if (typeof feedbackKey !== 'string' || !HASH_PATTERN.test(feedbackKey)) {
    return fail('feedbackKey must be a 64-char lowercase hex hash');
  }
  if (typeof channel !== 'string' || !CHANNEL_PATTERN.test(channel)) return fail('channel must match [a-z0-9_-], 1-32 chars');
  // Unlike message.routed, the source key is not optional: without it the rating matches no session.
  if (!isValidSourceKey(channel, sourceKey)) return fail('sourceKey is invalid for the channel');
  if (typeof conversationId !== 'string' || !HASH_PATTERN.test(conversationId)) {
    return fail('conversationId must be a 64-char lowercase hex hash');
  }
  if (rating !== 'positive' && rating !== 'negative') return fail('rating must be positive or negative');
  const anchorAt = parseInstant(p.anchorAt);
  if (!anchorAt) return fail('anchorAt must be an ISO-8601 date');
  const ratedAt = parseInstant(p.occurredAt);
  if (!ratedAt) return fail('occurredAt must be an ISO-8601 date');
  return { ok: true, feedback: { feedbackKey, channel, sourceKey, conversationId, rating, anchorAt, ratedAt } };
}

/** `session.feedback` v1: an end-of-session rating. Idempotent by feedbackKey, first one wins. */
export class FeedbackHandler implements EventHandler {
  constructor(private readonly repository: MessageEventRepository) {}

  async handle(envelopes: Envelope[]): Promise<HandlerResult> {
    const outcomes: HandlerOutcome[] = [];
    const ratings: NewFeedback[] = [];
    for (const { payload } of envelopes) {
      const parsed = parseFeedback(payload);
      if (parsed.ok) {
        ratings.push(parsed.feedback);
        outcomes.push({ outcome: 'ack' });
      } else {
        outcomes.push({ outcome: 'dead', reason: parsed.reason });
      }
    }
    const inserted = await this.repository.insertFeedback(ratings);
    return { outcomes, inserted };
  }
}
