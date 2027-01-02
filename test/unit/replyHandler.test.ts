import { InMemoryHandoffRepository } from '../fakes/InMemoryHandoffRepository';
import { describe, expect, it } from 'vitest';
import { createHandlerRegistry } from '../../src/application/handlers/createHandlerRegistry';
import { ReplyHandler } from '../../src/application/handlers/ReplyHandler';
import { RoutedHandler } from '../../src/application/handlers/RoutedHandler';
import { parseEnvelope } from '../../src/domain/envelope';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';

const now = () => new Date('2026-06-08T10:00:00Z');
const key = 'a'.repeat(64);
const reply = (payload: Record<string, unknown>) => ({
  type: 'message.reply' as const,
  schemaVersion: 1,
  sourceId: 'e1',
  payload,
});

describe('message.reply', () => {
  it('is a supported envelope type and has a handler', () => {
    const parsed = parseEnvelope({ id: '1-0', fields: { type: 'message.reply', schemaVersion: '1', payload: '{}' } });
    expect(parsed.ok).toBe(true);
    const registry = createHandlerRegistry({ handoffEvents: new InMemoryHandoffRepository(),
      messageEvents: new InMemoryMessageEventRepository(),
      statusEvents: {} as never,
      usageEvents: {} as never,
      now,
    });
    expect(registry['message.reply@1']).toBeInstanceOf(ReplyHandler);
  });

  it('stores the delivered reply once', async () => {
    const repository = new InMemoryMessageEventRepository();
    const handler = new ReplyHandler(repository, now);
    const envelope = reply({ replyKey: key, occurredAt: '2026-06-08T09:59:00Z' });
    expect((await handler.handle([envelope])).inserted).toBe(1);
    expect((await handler.handle([envelope])).inserted).toBe(0);
    expect(repository.replies.get(key)).toEqual(new Date('2026-06-08T09:59:00Z'));
  });

  it.each<[Record<string, unknown>, string]>([
    [{}, 'missing key'],
    [{ replyKey: 'wamid.ABC' }, 'raw message id'],
    [{ replyKey: key, occurredAt: 'yesterday' }, 'invalid date'],
  ])('dead-letters %j (%s)', async (payload) => {
    const result = await new ReplyHandler(new InMemoryMessageEventRepository(), now).handle([reply(payload)]);
    expect(result.outcomes[0]?.outcome).toBe('dead');
  });
});

describe('message.routed additive fields', () => {
  const stored = async (extra: Record<string, unknown>, channel = 'web') => {
    const repository = new InMemoryMessageEventRepository();
    const result = await new RoutedHandler(repository, now).handle([
      {
        type: 'message.routed',
        schemaVersion: 1,
        sourceId: 's1',
        payload: { channel, conversationId: 'b'.repeat(64), matched: true, outcome: 'ok', ...extra },
      },
    ]);
    expect(result.outcomes).toEqual([{ outcome: 'ack' }]);
    return repository.rows.get('s1');
  };

  it('defaults them for events from older producers', async () => {
    expect(await stored({})).toMatchObject({ sourceKey: null, anonymous: false, replyKey: null });
  });

  it('stores them when present', async () => {
    expect(await stored({ sourceKey: 'widget-home', anonymous: true, replyKey: key })).toMatchObject({
      sourceKey: 'widget-home',
      anonymous: true,
      replyKey: key,
    });
  });

  it.each([
    ['web', '5491155556666'],
    ['web', 'has space'],
    ['whatsapp', 'not-digits'],
    ['whatsapp', 42],
  ])('drops an invalid %s source key (%s) but keeps the event', async (channel, sourceKey) => {
    expect((await stored({ sourceKey }, channel))?.sourceKey).toBeNull();
  });

  it.each(['wamid.ABC', 12])('drops an invalid reply key (%s) but keeps the event', async (replyKey) => {
    expect((await stored({ replyKey }))?.replyKey).toBeNull();
  });
});
