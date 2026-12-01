import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MIGRATIONS_TABLE,
  loadMigrations,
  migrationStatus,
  runMigrations,
  type AppliedMigration,
  type Migration,
  type MigrationDb,
} from '../../src/infrastructure/db/migrator';

class FakeMigrationDb implements MigrationDb {
  rows: AppliedMigration[] = [];
  executed: string[] = [];
  controlTableEnsured = 0;
  async ensureControlTable(): Promise<void> {
    this.controlTableEnsured += 1;
  }
  async applied(): Promise<AppliedMigration[]> {
    return [...this.rows];
  }
  async apply(migration: Migration): Promise<void> {
    this.executed.push(migration.name);
    this.rows.push({ name: migration.name, checksum: migration.checksum });
  }
}

const migration = (name: string, sql: string, checksum = `sum-${name}`): Migration => ({
  name,
  sql,
  checksum,
});

const dirs: string[] = [];
function tmpMigrations(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'analytics-migrations-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

describe('loadMigrations', () => {
  it('returns migrations sorted by file name, keeping only the up section', () => {
    const dir = tmpMigrations({
      '002_b.sql': '-- migrate:up\nCREATE TABLE b (id int);\n-- migrate:down\nDROP TABLE b;\n',
      '001_a.sql': 'CREATE TABLE a (id int);\n',
    });
    const loaded = loadMigrations(dir);
    expect(loaded.map((m) => m.name)).toEqual(['001_a.sql', '002_b.sql']);
    expect(loaded[1]?.sql).toContain('CREATE TABLE b');
    expect(loaded[1]?.sql).not.toContain('DROP TABLE');
  });

  it('computes a checksum that ignores CRLF differences and detects edits', () => {
    const lf = loadMigrations(tmpMigrations({ '001_a.sql': 'SELECT 1;\nSELECT 2;\n' }))[0];
    const crlf = loadMigrations(tmpMigrations({ '001_a.sql': 'SELECT 1;\r\nSELECT 2;\r\n' }))[0];
    const edited = loadMigrations(tmpMigrations({ '001_a.sql': 'SELECT 1;\nSELECT 3;\n' }))[0];
    expect(lf?.checksum).toBe(crlf?.checksum);
    expect(lf?.checksum).not.toBe(edited?.checksum);
  });

  it('rejects file names that do not match NNN_name.sql', () => {
    expect(() => loadMigrations(tmpMigrations({ 'bad.sql': 'SELECT 1;' }))).toThrow(/bad\.sql/);
  });

  it('ships 001_message_events with the idempotency key, schema version and indexes', () => {
    const [first] = loadMigrations(resolve(__dirname, '../../migrations'));
    expect(first?.name).toBe('001_message_events.sql');
    expect(first?.sql).toMatch(/CREATE TABLE message_events/);
    expect(first?.sql).toMatch(/source_id\s+text\s+NOT NULL UNIQUE/);
    expect(first?.sql).toMatch(/schema_version\s+smallint/);
    expect(first?.sql).toMatch(/message_events_occurred_at_idx/);
    expect(first?.sql).toMatch(/message_events_channel_occurred_at_idx/);
  });
});

describe('runMigrations', () => {
  it('records into schema_migrations_analytics', () => {
    expect(MIGRATIONS_TABLE).toBe('schema_migrations_analytics');
  });

  it('applies pending migrations in version order', async () => {
    const db = new FakeMigrationDb();
    const applied = await runMigrations(db, [migration('002_b.sql', 'B'), migration('001_a.sql', 'A')]);
    expect(applied).toEqual(['001_a.sql', '002_b.sql']);
    expect(db.executed).toEqual(['001_a.sql', '002_b.sql']);
    expect(db.controlTableEnsured).toBe(1);
  });

  it('is idempotent: a second run applies nothing, a new file applies only itself', async () => {
    const db = new FakeMigrationDb();
    const files = [migration('001_a.sql', 'A')];
    await runMigrations(db, files);
    expect(await runMigrations(db, files)).toEqual([]);
    const next = await runMigrations(db, [...files, migration('002_b.sql', 'B')]);
    expect(next).toEqual(['002_b.sql']);
    expect(db.executed).toEqual(['001_a.sql', '002_b.sql']);
  });

  it('refuses to continue when an applied migration changed on disk', async () => {
    const db = new FakeMigrationDb();
    await runMigrations(db, [migration('001_a.sql', 'A', 'old')]);
    await expect(runMigrations(db, [migration('001_a.sql', 'A2', 'new')])).rejects.toThrow(
      /001_a\.sql.*checksum/
    );
    expect(db.executed).toEqual(['001_a.sql']);
  });
});

describe('migrationStatus', () => {
  it('marks applied and pending migrations', async () => {
    const db = new FakeMigrationDb();
    await runMigrations(db, [migration('001_a.sql', 'A')]);
    const status = await migrationStatus(db, [migration('001_a.sql', 'A'), migration('002_b.sql', 'B')]);
    expect(status).toEqual([
      { name: '001_a.sql', state: 'applied' },
      { name: '002_b.sql', state: 'pending' },
    ]);
  });
});
