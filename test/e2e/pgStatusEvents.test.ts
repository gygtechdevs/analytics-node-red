import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StatusHandler } from '../../src/application/handlers/StatusHandler';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgStatusEventRepository } from '../../src/infrastructure/repositories/PgStatusEventRepository';

/**
 * Real-Postgres contract test for the status upsert. Skipped unless TEST_DATABASE_URL points at a
 * disposable database (CI provides one); `npm test` stays fake-only by default.
 */
const url = process.env.TEST_DATABASE_URL;

const envelope = (sourceId: string, payload: Record<string, unknown>) => ({
  type: 'message.status' as const,
  schemaVersion: 1,
  sourceId,
  payload: { wamid: 'wamid.IT1', errorCodes: [], ...payload },
});

describe.skipIf(!url)('wa_status_events on real Postgres [S-MSG-12]', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());

  it('merges out-of-order statuses into one row and a replay changes nothing', async () => {
    await pool.query('TRUNCATE wa_status_events');
    const handler = new StatusHandler(new PgStatusEventRepository(pool), () => new Date('2026-11-05T12:00:00Z'));
    const sent = envelope('it-1', {
      status: 'sent',
      timestamp: '2026-11-05T10:00:00.000Z',
      pricing: { type: 'regular', category: 'utility', pricingModel: 'PMP', billable: true },
      country: 'AR',
    });
    const read = envelope('it-2', { status: 'read', timestamp: '2026-11-05T10:05:00.000Z', pricing: null, country: null });

    expect((await handler.handle([read])).inserted).toBe(1);
    expect((await handler.handle([sent])).inserted).toBe(0);
    await handler.handle([sent, read]);

    const { rows } = await pool.query(
      'SELECT wamid, first_source_id, latest_status, pricing_category, billable, country FROM wa_status_events'
    );
    expect(rows).toEqual([
      { wamid: 'wamid.IT1', first_source_id: 'it-1', latest_status: 'read', pricing_category: 'utility', billable: true, country: 'AR' },
    ]);
  });

  it('keeps pricing NULL (unknown) when no status carried it', async () => {
    await pool.query('TRUNCATE wa_status_events');
    const handler = new StatusHandler(new PgStatusEventRepository(pool), () => new Date());
    await handler.handle([envelope('it-3', { status: 'delivered', timestamp: '2026-11-05T10:00:00.000Z', pricing: null, country: null })]);
    const { rows } = await pool.query('SELECT pricing_category, billable, billed_at FROM wa_status_events');
    expect(rows).toEqual([{ pricing_category: null, billable: null, billed_at: null }]);
  });
});
