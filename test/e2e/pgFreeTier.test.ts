import { resolve } from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StatusHandler } from '../../src/application/handlers/StatusHandler';
import { FreeTierUseCase } from '../../src/application/use-cases/FreeTierUseCase';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgFreeTierRepository } from '../../src/infrastructure/repositories/PgFreeTierRepository';
import { PgStatusEventRepository } from '../../src/infrastructure/repositories/PgStatusEventRepository';

/** Real-Postgres contract test of the free-tier counter. Skipped unless TEST_DATABASE_URL is set. */
const url = process.env.TEST_DATABASE_URL;

const free = { type: 'free_customer_service', category: 'service', pricingModel: 'PMP', billable: false, subtype: 'free_tier' };
const status = (wamid: string, state: string, timestamp: string, extra: Record<string, unknown> = {}) => ({
  type: 'message.status' as const,
  schemaVersion: 1,
  sourceId: `${wamid}-${state}`,
  payload: { wamid, status: state, timestamp, errorCodes: [], country: 'AR', pricing: free, phoneNumberId: '106', ...extra },
});

describe.skipIf(!url)('free service tier on real Postgres', () => {
  let pool: Pool;

  beforeAll(async () => {
    pool = new Pool({ connectionString: url });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());

  it('counts each message once, skips failed ones, honours the month boundary and keeps unknown numbers', async () => {
    await pool.query('TRUNCATE wa_status_events');
    const handler = new StatusHandler(new PgStatusEventRepository(pool), () => new Date());
    const at = '2026-12-02T10:00:00.000Z';
    for (const state of ['sent', 'delivered', 'read']) await handler.handle([status('w1', state, at)]);
    await handler.handle([status('w2', 'sent', at)]);
    await handler.handle([status('w2', 'failed', at, { pricing: null })]);
    // 02:00Z on Dec 1st is still November in Buenos Aires.
    await handler.handle([status('w3', 'sent', '2026-12-01T02:00:00.000Z')]);
    // Old producer: no number, no subtype.
    await handler.handle([status('w4', 'sent', at, { phoneNumberId: undefined, pricing: { ...free, subtype: undefined } })]);
    // A later status without the number never erases it.
    await handler.handle([status('w1', 'read', at, { phoneNumberId: undefined, pricing: null })]);

    const useCase = new FreeTierUseCase(
      new PgFreeTierRepository(pool),
      { limit: 1000, warningPercent: 80, timeZone: 'America/Argentina/Buenos_Aires' },
      () => new Date('2026-12-05T00:00:00Z'),
    );
    const { numbers } = await useCase.execute();
    expect(numbers.map((n) => [n.numberId, n.freeUsed, n.paid, n.level])).toEqual([
      ['106', 1, 0, 'ok'],
      [null, 1, 0, 'unknown'],
    ]);
    const { rows } = await pool.query('SELECT pricing_subtype, business_number_id FROM wa_status_events WHERE wamid = $1', ['w1']);
    expect(rows).toEqual([{ pricing_subtype: 'free_tier', business_number_id: '106' }]);
  });
});
