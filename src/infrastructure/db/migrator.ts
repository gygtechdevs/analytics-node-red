import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';

/** Own control table: this service shares an RDS instance with other schemas' runners. */
export const MIGRATIONS_TABLE = 'schema_migrations_analytics';

const FILE_NAME = /^(\d{3,})_[A-Za-z0-9][A-Za-z0-9._-]*\.sql$/;
const UP_MARKER = '-- migrate:up';
const DOWN_MARKER = '-- migrate:down';
const CONCURRENT_INDEX_MARKER = /^-- migrate:concurrent-index ([a-z_][a-z0-9_]*)\s*$/m;
const LOCK_WAIT_MS = 5 * 60_000;

export interface Migration {
  name: string;
  sql: string;
  checksum: string;
  /** Set for a single `CREATE INDEX CONCURRENTLY` migration, which cannot run in a transaction. */
  concurrentIndex?: string;
}

export interface AppliedMigration {
  name: string;
  checksum: string;
}

/** Port the runner needs: keeps ordering/idempotency logic testable without a database. */
export interface MigrationDb {
  ensureControlTable(): Promise<void>;
  applied(): Promise<AppliedMigration[]>;
  /** Runs the SQL and records the migration: atomically, except for concurrent index builds. */
  apply(migration: Migration): Promise<void>;
  /** Runs `work` while no other runner of the same schema is migrating. */
  exclusive?<T>(work: () => Promise<T>): Promise<T>;
}

const checksumOf = (sql: string): string =>
  createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');

function upSection(sql: string): string {
  const afterUp = sql.includes(UP_MARKER) ? sql.slice(sql.indexOf(UP_MARKER) + UP_MARKER.length) : sql;
  const downAt = afterUp.indexOf(DOWN_MARKER);
  return (downAt === -1 ? afterUp : afterUp.slice(0, downAt)).trim();
}

export function loadMigrations(dir: string): Migration[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((file) => {
      if (!FILE_NAME.test(file)) throw new Error(`Invalid migration file name: ${file} (expected NNN_name.sql)`);
      const raw = readFileSync(join(dir, file), 'utf8');
      const concurrentIndex = CONCURRENT_INDEX_MARKER.exec(raw)?.[1];
      return { name: file, sql: upSection(raw), checksum: checksumOf(raw), ...(concurrentIndex && { concurrentIndex }) };
    });
}

/** Applies pending migrations in name order; returns the names applied this run. */
export async function runMigrations(db: MigrationDb, migrations: Migration[]): Promise<string[]> {
  return db.exclusive ? db.exclusive(() => applyPending(db, migrations)) : applyPending(db, migrations);
}

async function applyPending(db: MigrationDb, migrations: Migration[]): Promise<string[]> {
  await db.ensureControlTable();
  const done = new Map((await db.applied()).map((row) => [row.name, row.checksum]));
  const ordered = [...migrations].sort((a, b) => a.name.localeCompare(b.name));
  const appliedNow: string[] = [];
  for (const migration of ordered) {
    const recorded = done.get(migration.name);
    if (recorded === undefined) {
      await db.apply(migration);
      appliedNow.push(migration.name);
    } else if (recorded !== migration.checksum) {
      throw new Error(`Migration ${migration.name} was modified after being applied (checksum mismatch)`);
    }
  }
  return appliedNow;
}

export async function migrationStatus(
  db: MigrationDb,
  migrations: Migration[]
): Promise<Array<{ name: string; state: 'applied' | 'pending' }>> {
  await db.ensureControlTable();
  const done = new Set((await db.applied()).map((row) => row.name));
  return migrations.map((m) => ({ name: m.name, state: done.has(m.name) ? 'applied' : 'pending' }));
}

export class PgMigrationDb implements MigrationDb {
  constructor(private readonly pool: Pool) {}

  /**
   * One runner per schema, or a second one would drop an index that is still being built. Polled:
   * a session blocked in pg_advisory_lock holds a snapshot that a concurrent index build waits for.
   */
  async exclusive<T>(work: () => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      const deadline = Date.now() + LOCK_WAIT_MS;
      const tryLock = `SELECT pg_try_advisory_lock(hashtext($1 || ':' || current_schema())) AS ok`;
      while (!(await client.query(tryLock, [MIGRATIONS_TABLE])).rows[0].ok) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for another migration run to finish');
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      return await work();
    } finally {
      // Closing the session releases the advisory lock, whatever happened above.
      client.release(true);
    }
  }

  async ensureControlTable(): Promise<void> {
    await this.pool.query(
      `CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
         name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`
    );
  }

  async applied(): Promise<AppliedMigration[]> {
    const result = await this.pool.query<AppliedMigration>(
      `SELECT name, checksum FROM ${MIGRATIONS_TABLE} ORDER BY name`
    );
    return result.rows;
  }

  /**
   * Not atomic, but safe to re-run: an INVALID leftover of a failed build is dropped first, a valid
   * index from a run that died before recording itself is kept, and only a valid index is recorded.
   */
  private async applyConcurrentIndex(migration: Migration, index: string): Promise<void> {
    const client = await this.pool.connect();
    const valid = async (): Promise<boolean | undefined> =>
      (await client.query('SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)', [index])).rows[0]
        ?.indisvalid;
    try {
      if ((await valid()) === false) await client.query(`DROP INDEX CONCURRENTLY ${index}`);
      await client.query(migration.sql);
      if ((await valid()) !== true) throw new Error(`Migration ${migration.name} did not leave a valid index ${index}`);
      await client.query(
        `INSERT INTO ${MIGRATIONS_TABLE} (name, checksum) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING`,
        [migration.name, migration.checksum]
      );
    } finally {
      client.release();
    }
  }

  async apply(migration: Migration): Promise<void> {
    if (migration.concurrentIndex) return this.applyConcurrentIndex(migration, migration.concurrentIndex);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(migration.sql);
      await client.query(`INSERT INTO ${MIGRATIONS_TABLE} (name, checksum) VALUES ($1, $2)`, [
        migration.name,
        migration.checksum,
      ]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
