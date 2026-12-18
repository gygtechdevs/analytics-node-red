import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import type { MessageEventRepository, NewMessageEvent } from '../../src/domain/repositories/MessageEventRepository';
import { PgMessageEventRepository } from '../../src/infrastructure/repositories/PgMessageEventRepository';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';

/** Idempotency of tracked events: one row per inbound message however often it is retried or replayed. */
const key = 'a'.repeat(64);
const attempt = (sourceId: string, at: string, over: Partial<NewMessageEvent> = {}): NewMessageEvent => ({
  sourceId,
  schemaVersion: 1,
  occurredAt: new Date(at),
  channel: 'whatsapp',
  channelName: null,
  sourceKey: '111111',
  anonymous: false,
  replyKey: key,
  conversationId: 'c'.repeat(64),
  intent: 'saldo',
  matched: true,
  tags: [],
  routedStep: 'stepin/saldo',
  outcome: 'ok',
  nodeRedStatus: 200,
  durationMs: 10,
  ...over,
});
const failed = attempt('try-1', '2026-06-08T10:00:00Z', { outcome: 'error', nodeRedStatus: 500 });
const succeeded = attempt('try-2', '2026-06-08T10:01:00Z');
const range = { from: new Date('2026-06-08T00:00:00Z'), to: new Date('2026-06-09T00:00:00Z') };

function runSuite(name: string, setup: () => Promise<MessageEventRepository>) {
  describe(`${name}: tracked events`, () => {
    let repository: MessageEventRepository;
    beforeEach(async () => {
      repository = await setup();
    });
    const state = async () => {
      const totals = await repository.totals(range);
      return { total: totals.totalMessages, errors: totals.errorMessages };
    };

    it('keeps one row per message, with the outcome of the latest attempt', async () => {
      await repository.insertMany([failed]);
      await repository.insertMany([succeeded]);
      expect(await state()).toEqual({ total: 1, errors: 0 });
    });

    it('ignores an older attempt that arrives late or is replayed', async () => {
      await repository.insertMany([succeeded]);
      await repository.insertMany([failed]);
      await repository.insertMany([succeeded]);
      expect(await state()).toEqual({ total: 1, errors: 0 });
    });

    it('handles both attempts in one batch', async () => {
      await repository.insertMany([succeeded, failed]);
      expect(await state()).toEqual({ total: 1, errors: 0 });
    });

    it('still dedupes untracked events by source id, next to tracked ones', async () => {
      const legacy = attempt('legacy', '2026-06-08T11:00:00Z', { replyKey: null });
      await repository.insertMany([legacy, succeeded]);
      await repository.insertMany([legacy]);
      expect((await state()).total).toBe(2);
    });

    it('skips a tracked redelivery of an event stored without a reply key, keeping the rest of the batch', async () => {
      // Rolling deploy: the previous version stored the event before it knew about reply keys.
      await repository.insertMany([{ ...succeeded, replyKey: null }]);
      const other = attempt('other', '2026-06-08T10:02:00Z', { replyKey: 'b'.repeat(64) });
      const legacy = attempt('legacy', '2026-06-08T11:00:00Z', { replyKey: null });
      await expect(repository.insertMany([succeeded, other, legacy])).resolves.toBe(2);
      expect((await state()).total).toBe(3);
    });

    it('records a delivered reply once', async () => {
      const reply = { replyKey: key, deliveredAt: new Date() };
      expect(await repository.insertReplies([reply, reply])).toBe(1);
      expect(await repository.insertReplies([reply])).toBe(0);
    });

    it('counts a reply that arrives before its routed event', async () => {
      await repository.insertReplies([{ replyKey: key, deliveredAt: new Date() }]);
      await repository.insertMany([succeeded]);
      expect((await repository.interactionGroups(range))[0]?.answered).toBe(1);
    });

    it('does not count anonymous events as distinct conversations', async () => {
      await repository.insertMany([
        attempt('anon', '2026-06-08T12:00:00Z', { replyKey: null, anonymous: true, channel: 'web', conversationId: 'e'.repeat(64) }),
        succeeded,
      ]);
      expect((await repository.totals(range)).uniqueConversations).toBe(1);
      expect((await repository.byChannel(range)).find((r) => r.channel === 'web')?.conversations).toBe(0);
    });
  });
}

runSuite('in-memory', async () => new InMemoryMessageEventRepository());

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('real Postgres', () => {
  const schema = 'reply_tracking_test';
  let pool: Pool;
  beforeAll(async () => {
    const setup = new Pool({ connectionString: url });
    await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await setup.end();
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());
  runSuite('Pg', async () => {
    await pool.query('TRUNCATE message_events, message_replies, medios');
    return new PgMessageEventRepository(pool);
  });
});
