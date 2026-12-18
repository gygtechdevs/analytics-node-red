import { describe, expect, it } from 'vitest';
import { FeedbackHandler } from '../../src/application/handlers/FeedbackHandler';
import { parseEnvelope, type Envelope } from '../../src/domain/envelope';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';

const valid = {
  feedbackKey: 'a'.repeat(64),
  channel: 'whatsapp',
  sourceKey: '111111',
  conversationId: 'c'.repeat(64),
  rating: 'positive',
  anchorAt: '2026-06-08T10:30:00.000Z',
  occurredAt: '2026-06-08T11:00:00.000Z',
};
const envelope = (payload: Record<string, unknown>): Envelope => ({
  type: 'session.feedback',
  schemaVersion: 1,
  sourceId: 'e1',
  payload,
});
const run = async (payloads: Record<string, unknown>[], repository = new InMemoryMessageEventRepository()) => ({
  repository,
  result: await new FeedbackHandler(repository).handle(payloads.map(envelope)),
});

describe('session.feedback v1', () => {
  it('is a supported envelope type', () => {
    const parsed = parseEnvelope({
      id: '1-0',
      fields: { type: 'session.feedback', schemaVersion: '1', eventId: 'x', payload: JSON.stringify(valid) },
    });
    expect(parsed.ok).toBe(true);
  });

  it('stores a valid rating', async () => {
    const { repository, result } = await run([valid]);
    expect(result).toEqual({ outcomes: [{ outcome: 'ack' }], inserted: 1 });
    expect(repository.feedback.get(valid.feedbackKey)).toEqual({
      feedbackKey: valid.feedbackKey,
      channel: 'whatsapp',
      sourceKey: '111111',
      conversationId: valid.conversationId,
      rating: 'positive',
      anchorAt: new Date(valid.anchorAt),
      ratedAt: new Date(valid.occurredAt),
    });
  });

  it('is idempotent by feedbackKey: the first answer to a prompt wins', async () => {
    const { repository } = await run([valid]);
    const { result } = await run([valid, { ...valid, rating: 'negative' }], repository);
    expect(result.inserted).toBe(0);
    expect(repository.feedback.get(valid.feedbackKey)?.rating).toBe('positive');
  });

  it.each<[string, Record<string, unknown>]>([
    ['missing feedbackKey', { feedbackKey: undefined }],
    ['raw feedbackKey', { feedbackKey: 'abc' }],
    ['bad channel', { channel: 'What App' }],
    ['missing sourceKey', { sourceKey: undefined }],
    ['phone-like web source', { channel: 'web', sourceKey: '5491155556666' }],
    ['raw conversation id', { conversationId: '5491155556666' }],
    ['unknown rating', { rating: 'meh' }],
    ['missing anchorAt', { anchorAt: undefined }],
    ['bad anchorAt', { anchorAt: 'yesterday' }],
    ['missing occurredAt', { occurredAt: undefined }],
  ])('dead-letters %s', async (_name, over) => {
    const { repository, result } = await run([{ ...valid, ...over }]);
    expect(result.outcomes[0]?.outcome).toBe('dead');
    expect(repository.feedback.size).toBe(0);
  });

  it('propagates a database failure so the entry is redelivered', async () => {
    const repository = new InMemoryMessageEventRepository();
    repository.failWith = new Error('db down');
    await expect(run([valid], repository)).rejects.toThrow('db down');
  });
});
