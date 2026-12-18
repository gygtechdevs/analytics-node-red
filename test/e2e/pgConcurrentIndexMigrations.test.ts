import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';

/** Migrations that touch the populated message_events table while the previous pods serve traffic. */
const url = process.env.TEST_DATABASE_URL;
const migrations = loadMigrations(resolve(__dirname, '../../migrations'));
const before = (prefix: string) => migrations.filter((m) => m.name < prefix);
const indexes = ['message_events_conversation_idx', 'message_events_reply_key_idx'];

describe.skipIf(!url)('real Postgres: message_events index migrations', () => {
  const schema = 'concurrent_index_test';
  let pool: Pool;
  const migrate = (list = migrations) => runMigrations(new PgMigrationDb(pool), list);
  const insertEvent = (query: Pool['query'], sourceId: string) =>
    query(
      `INSERT INTO message_events (source_id, occurred_at, channel, conversation_id, matched, outcome)
       VALUES ($1, now(), 'web', 'c', false, 'ok')`,
      [sourceId]
    );
  const validity = async () =>
    (
      await pool.query(
        `SELECT c.relname AS name, i.indisvalid AS valid
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE c.relnamespace = $1::regnamespace AND c.relname = ANY($2) ORDER BY 1`,
        [schema, indexes]
      )
    ).rows;
  const allValid = indexes.map((name) => ({ name, valid: true }));

  beforeEach(async () => {
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await migrate(before('008'));
    await insertEvent(pool.query.bind(pool), 'existing');
  });
  afterEach(async () => pool.end());

  it('gives up on a busy table after lock_timeout instead of queueing traffic behind the ALTER', async () => {
    const reader = await pool.connect();
    try {
      await reader.query('BEGIN; SELECT count(*) FROM message_events');
      const outcome = await Promise.race([
        migrate().then(
          () => 'applied',
          (error: { code?: string }) => error.code
        ),
        new Promise((done) => setTimeout(() => done('still waiting for the lock'), 12_000)),
      ]);
      expect(outcome).toBe('55P03');
    } finally {
      // Destroying the connection ends its transaction.
      reader.release(true);
    }
    await migrate();
    expect(await validity()).toEqual(allValid);
  }, 30_000);

  it('builds the indexes outside the DDL transaction, without blocking reads or writes', async () => {
    await migrate(before('010'));
    expect(await validity()).toEqual([]);

    const writer = await pool.connect();
    const traffic = await pool.connect();
    let run: Promise<string[]> | undefined;
    try {
      // An open write transaction keeps the concurrent build waiting, so traffic is probed mid-build.
      await writer.query('BEGIN');
      await insertEvent(writer.query.bind(writer), 'in-flight');
      run = migrate();
      run.catch(() => undefined);
      await expect
        .poll(
          async () =>
            (
              await traffic.query(
                `SELECT count(*)::int AS n FROM pg_stat_progress_create_index
                  WHERE relid = 'message_events'::regclass AND phase LIKE 'waiting for writers%'`
              )
            ).rows[0].n,
          { timeout: 10_000 }
        )
        .toBe(1);
      await traffic.query(`SET lock_timeout = '1s'`);
      await insertEvent(traffic.query.bind(traffic), 'during-build');
      expect((await traffic.query('SELECT count(*)::int AS n FROM message_events')).rows[0].n).toBe(2);
      await writer.query('COMMIT');
      await run;
    } finally {
      writer.release(true);
      traffic.release(true);
    }
    expect(await validity()).toEqual(allValid);
    expect(await migrate()).toEqual([]);
  }, 30_000);

  it('rebuilds an INVALID index left behind by a failed concurrent build', async () => {
    await migrate(before('010'));
    await insertEvent(pool.query.bind(pool), 'duplicate');
    await pool.query(`UPDATE message_events SET reply_key = 'same'`);
    await expect(
      pool.query(
        `CREATE UNIQUE INDEX CONCURRENTLY message_events_reply_key_idx
           ON message_events (reply_key) WHERE reply_key IS NOT NULL`
      )
    ).rejects.toThrow();
    expect(await validity()).toEqual([{ name: 'message_events_reply_key_idx', valid: false }]);
    await pool.query('UPDATE message_events SET reply_key = NULL');

    await migrate();
    expect(await validity()).toEqual(allValid);
  }, 30_000);
});
