import { describe, expect, it } from 'vitest';
import type { NewMessageEvent } from '../../src/domain/repositories/MessageEventRepository';
import { PgMessageEventRepository } from '../../src/infrastructure/repositories/PgMessageEventRepository';

const event = (sourceId: string): NewMessageEvent => ({
  sourceId,
  sourceKey: null,
  anonymous: false,
  replyKey: null,
  schemaVersion: 1,
  occurredAt: new Date('2026-11-05T10:00:00.000Z'),
  channel: 'whatsapp',
  channelName: null,
  conversationId: 'a'.repeat(64),
  intent: null,
  matched: false,
  tags: [],
  routedStep: null,
  outcome: 'no_intent',
  nodeRedStatus: null,
  durationMs: null,
});

/** Records the query; the SQL is exercised against a real Postgres in the gated contract test. */
const fakePool = (rowCount: number | null) => {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const pool = {
    query: async (text: string, values: unknown[]) => {
      calls.push({ text, values });
      return { rowCount };
    },
  };
  return { calls, repository: new PgMessageEventRepository(pool as never) };
};

describe('PgMessageEventRepository.insertMany', () => {
  it('issues one multi-row INSERT ... ON CONFLICT (source_id) DO NOTHING', async () => {
    const { calls, repository } = fakePool(2);
    const inserted = await repository.insertMany([event('a'), event('b')]);
    expect(inserted).toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toContain('INSERT INTO message_events');
    expect(calls[0]?.text).toContain('ON CONFLICT (source_id) DO NOTHING');
    expect(calls[0]?.text).toMatch(/\(\$1, \$2, .*\$16\), \(\$17, /);
    expect(calls[0]?.values).toHaveLength(32);
    expect(calls[0]?.values.slice(0, 2)).toEqual(['a', 1]);
  });

  it('returns the number of rows actually inserted (duplicates excluded)', async () => {
    const { repository } = fakePool(1);
    expect(await repository.insertMany([event('a'), event('b')])).toBe(1);
  });

  it('does not query for an empty batch', async () => {
    const { calls, repository } = fakePool(0);
    expect(await repository.insertMany([])).toBe(0);
    expect(calls).toHaveLength(0);
  });
});
