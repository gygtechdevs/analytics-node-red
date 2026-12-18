import { describe, expect, it } from 'vitest';
import { RoutedHandler } from '../../src/application/handlers/RoutedHandler';
import type { Envelope } from '../../src/domain/envelope';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';

const NOW = new Date('2026-11-05T12:00:00.000Z');
const HASH = 'a'.repeat(64);

const payload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  occurredAt: '2026-11-05T10:00:00.000Z',
  channel: 'whatsapp',
  channelName: 'Support line',
  conversationId: HASH,
  intent: 'billing',
  matched: true,
  tags: ['vip'],
  routedStep: 'step-1',
  outcome: 'ok',
  nodeRedStatus: 200,
  durationMs: 42,
  ...overrides,
});

const envelope = (sourceId: string, body: Record<string, unknown> = payload()): Envelope => ({
  type: 'message.routed',
  schemaVersion: 1,
  sourceId,
  payload: body,
});

const setup = () => {
  const repository = new InMemoryMessageEventRepository();
  return { repository, handler: new RoutedHandler(repository, () => NOW) };
};

describe('RoutedHandler', () => {
  it('persists a valid event keyed by sourceId and acks it [S-ING-1]', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('1700-0')]);
    expect(result).toEqual({ outcomes: [{ outcome: 'ack' }], inserted: 1 });
    expect(repository.rows.get('1700-0')).toEqual({
      sourceId: '1700-0',
      schemaVersion: 1,
      occurredAt: new Date('2026-11-05T10:00:00.000Z'),
      channel: 'whatsapp',
      channelName: 'Support line',
      sourceKey: null,
      anonymous: false,
      replyKey: null,
      conversationId: HASH,
      intent: 'billing',
      matched: true,
      tags: ['vip'],
      routedStep: 'step-1',
      outcome: 'ok',
      nodeRedStatus: 200,
      durationMs: 42,
    });
  });

  it('replaying the same entry leaves one row and still acks [S-ING-2]', async () => {
    const { repository, handler } = setup();
    await handler.handle([envelope('1700-0')]);
    const replay = await handler.handle([envelope('1700-0')]);
    expect(replay).toEqual({ outcomes: [{ outcome: 'ack' }], inserted: 0 });
    expect(repository.rows.size).toBe(1);
  });

  it('collapses the same sourceId delivered twice in one batch', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('evt-1'), envelope('evt-1')]);
    expect(result.outcomes).toEqual([{ outcome: 'ack' }, { outcome: 'ack' }]);
    expect(repository.rows.size).toBe(1);
  });

  it('defaults optional fields: occurredAt to now, nulls and empty tags', async () => {
    const { repository, handler } = setup();
    await handler.handle([
      envelope('min', { channel: 'web', conversationId: HASH, matched: false, outcome: 'no_intent' }),
    ]);
    expect(repository.rows.get('min')).toMatchObject({
      occurredAt: NOW,
      channelName: null,
      intent: null,
      tags: [],
      routedStep: null,
      nodeRedStatus: null,
      durationMs: null,
    });
  });

  it.each([
    ['channel', { channel: 'Bad Channel!' }],
    ['conversationId', { conversationId: '5491155551234' }],
    ['matched', { matched: 'yes' }],
    ['outcome', { outcome: 'weird' }],
    ['tags', { tags: ['ok', 42] }],
    ['occurredAt', { occurredAt: 'not-a-date' }],
    ['durationMs', { durationMs: -1 }],
  ])('dead-letters an invalid %s and keeps valid siblings [S-ING-6]', async (field, bad) => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('bad', payload(bad)), envelope('good')]);
    expect(result.outcomes[0]).toEqual({ outcome: 'dead', reason: expect.stringContaining(field) });
    expect(result.outcomes[1]).toEqual({ outcome: 'ack' });
    expect([...repository.rows.keys()]).toEqual(['good']);
  });

  it('propagates repository failures so the caller can retry [S-ING-7]', async () => {
    const { repository, handler } = setup();
    repository.failWith = new Error('connection refused');
    await expect(handler.handle([envelope('1700-0')])).rejects.toThrow('connection refused');
    expect(repository.rows.size).toBe(0);
  });
});
