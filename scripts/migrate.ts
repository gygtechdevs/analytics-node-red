/**
 * Migration CLI.
 *
 *     npm run migrate:up
 *     npm run migrate:status
 *
 * Connects with the standard PG* environment variables (PGHOST, PGPORT, PGDATABASE, PGUSER,
 * PGPASSWORD) or DATABASE_URL, and PG_SSL=true for TLS. Run it with the schema OWNER credentials.
 */
import { resolve } from 'node:path';
import dotenv from 'dotenv';
import { Pool } from 'pg';
import { PgMigrationDb, loadMigrations, migrationStatus, runMigrations } from '../src/infrastructure/db/migrator';

dotenv.config();

async function main(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'up' && command !== 'status') {
    throw new Error('Usage: migrate.ts <up|status>');
  }
  const pool = new Pool({
    ...(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {}),
    ...(process.env.PG_SSL === 'true' ? { ssl: { rejectUnauthorized: false } } : {}),
  });
  try {
    const db = new PgMigrationDb(pool);
    const migrations = loadMigrations(resolve(__dirname, '../migrations'));
    if (command === 'up') {
      const applied = await runMigrations(db, migrations);
      console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Nothing to apply.');
    } else {
      for (const row of await migrationStatus(db, migrations)) console.log(`${row.state.padEnd(8)} ${row.name}`);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
