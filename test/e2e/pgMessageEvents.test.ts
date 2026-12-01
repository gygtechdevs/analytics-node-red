import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RoutedHandler } from '../../src/application/handlers/RoutedHandler';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgMessageEventRepository } from '../../src/infrastructure/repositories/PgMessageEventRepository';

/**
 * Real-Postgres contract test. Skipped unless TEST_DATABASE_URL points at a disposable database
 * (CI provides one); `npm test` stays fake-only by default.
 */
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('message_events on real Postgres [S-ING-1, S-ING-2]', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());

  it('stores the same event once however many times it is replayed', async () => {
    await pool.query('TRUNCATE message_events');
    const handler = new RoutedHandler(new PgMessageEventRepository(pool), () => new Date());
    const envelope = {
      type: 'message.routed' as const,
      schemaVersion: 1,
      sourceId: 'it-1700-0',
      payload: { channel: 'whatsapp', conversationId: 'd'.repeat(64), matched: true, outcome: 'ok', tags: ['vip'] },
    };
    expect((await handler.handle([envelope])).inserted).toBe(1);
    expect((await handler.handle([envelope])).inserted).toBe(0);
    const { rows } = await pool.query('SELECT source_id, schema_version, tags FROM message_events');
    expect(rows).toEqual([{ source_id: 'it-1700-0', schema_version: 1, tags: ['vip'] }]);
  });

  it('migrations are idempotent on a migrated database', async () => {
    const again = await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
    expect(again).toEqual([]);
  });
});
