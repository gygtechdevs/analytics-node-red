import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgHandoffRepository } from '../../src/infrastructure/repositories/PgHandoffRepository';

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('real Postgres: handoff ingestion', () => {
  const schema = 'handoff_events_test';
  let pool: Pool;
  beforeAll(async () => {
    const admin = new Pool({ connectionString: url });
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());

  const base = { occurredAt: new Date('2026-06-08T10:00:00Z') };
  const origin = { channel: 'whatsapp', sourceKey: null, conversationId: 'c'.repeat(64) };

  it('stores every event type once', async () => {
    const repository = new PgHandoffRepository(pool);
    const events = [
      { ...base, ...origin, sourceId: '1', type: 'requested' as const, handoffId: 'h1', derivationId: null, groupId: 'g', intent: null, tags: ['a'] },
      { ...base, ...origin, sourceId: '2', type: 'rejected' as const, requestId: 'r1', reason: 'unavailable' as const },
      { ...base, sourceId: '3', type: 'assigned' as const, handoffId: 'h1', groupId: null, advisorKey: 'a1', mode: 'auto' as const },
      { ...base, sourceId: '4', type: 'first_response' as const, handoffId: 'h1', advisorKey: 'a1' },
      { ...base, sourceId: '5', type: 'transferred' as const, handoffId: 'h1', newHandoffId: 'h2', groupId: 'g2' },
      { ...base, sourceId: '6', type: 'closed' as const, handoffId: 'h2', reason: null },
      { ...base, sourceId: '7', type: 'expired' as const, handoffId: 'h3', reason: 'live_unavailable' as const },
    ];
    expect(await repository.insertEvents(events)).toBe(7);
    expect(await repository.insertEvents(events)).toBe(0);
  });

  it('stores a message once by messageKey or sourceId', async () => {
    const repository = new PgHandoffRepository(pool);
    const message = { ...base, ...origin, sourceId: 'm-1', messageKey: 'k1', sender: 'client' as const };
    expect(await repository.insertMessages([message, message])).toBe(1);
    expect(await repository.insertMessages([{ ...message, sourceId: 'm-2' }, { ...message, messageKey: 'k2' }])).toBe(0);
  });
});
