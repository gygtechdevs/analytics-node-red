import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { StatusHandler } from '../../src/application/handlers/StatusHandler';
import type { Envelope } from '../../src/domain/envelope';
import { PgFreeTierRepository } from '../../src/infrastructure/repositories/PgFreeTierRepository';
import { PgStatusEventRepository } from '../../src/infrastructure/repositories/PgStatusEventRepository';
import { InMemoryStatusEventRepository } from '../fakes/InMemoryStatusEventRepository';

const pricing = { type: 'free_customer_service', category: 'service', pricingModel: 'PMP', billable: false, subtype: 'free_tier' };
const envelope = (sourceId: string, extra: Record<string, unknown>): Envelope => ({
  type: 'message.status',
  schemaVersion: 1,
  sourceId,
  payload: { wamid: 'wamid.1', status: 'sent', timestamp: '2026-12-01T10:00:00.000Z', errorCodes: [], country: 'AR', ...extra },
});
const setup = () => {
  const repository = new InMemoryStatusEventRepository();
  return { repository, handler: new StatusHandler(repository, () => new Date()) };
};

describe('StatusHandler: business number and pricing subtype', () => {
  it('stores both once per wamid, whatever order the statuses arrive in', async () => {
    const { repository, handler } = setup();
    await handler.handle([envelope('e2', { status: 'delivered', pricing: null })]);
    await handler.handle([envelope('e1', { phoneNumberId: '106540352242922', pricing })]);
    expect(repository.rows.size).toBe(1);
    expect(repository.rows.get('wamid.1')).toMatchObject({ businessNumberId: '106540352242922', pricingSubtype: 'free_tier' });
  });

  it('accepts old payloads without them (stored as unknown, never dropped)', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('old', { pricing: { type: 'regular', category: 'service', pricingModel: 'PMP', billable: true } })]);
    expect(result.outcomes).toEqual([{ outcome: 'ack' }]);
    expect(repository.rows.get('wamid.1')).toMatchObject({ businessNumberId: null, pricingSubtype: null });
  });

  it.each([
    ['phoneNumberId', { phoneNumberId: '+54 9 11 5555' }],
    ['phoneNumberId', { phoneNumberId: 42 }],
    ['subtype', { pricing: { ...pricing, subtype: 7 } }],
  ])('dead-letters an invalid %s', async (field, bad) => {
    const { handler } = setup();
    const result = await handler.handle([envelope('bad', bad)]);
    expect(result.outcomes[0]).toEqual({ outcome: 'dead', reason: expect.stringContaining(field) });
  });
});

describe('persistence', () => {
  const recording = () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    return {
      calls,
      pool: { query: async (text: string, values: unknown[]) => (calls.push({ text, values }), { rows: [] }) } as never,
    };
  };

  it('upserts the two new columns without ever erasing a known business number', async () => {
    const { calls, pool } = recording();
    await new PgStatusEventRepository(pool).upsertMany([
      {
        sourceId: 'e', wamid: 'w', status: 'sent', occurredAt: new Date(), billedAt: new Date(), errorCodes: [],
        pricingType: 'regular', pricingCategory: 'service', pricingModel: 'PMP', billable: true, country: 'AR',
        businessNumberId: '106', pricingSubtype: 'free_tier',
      },
    ]);
    expect(calls[0]?.text).toMatch(/business_number_id = COALESCE\(wa_status_events\.business_number_id, EXCLUDED\.business_number_id\)/);
    expect(calls[0]?.text).toMatch(/pricing_subtype = CASE WHEN/);
    expect(calls[0]?.values).toEqual(expect.arrayContaining(['106', 'free_tier']));
  });

  it('aggregates one row per message, excluding failed ones', async () => {
    const { calls, pool } = recording();
    const range = { from: new Date('2026-12-01T03:00:00Z'), to: new Date('2027-01-01T03:00:00Z') };
    await new PgFreeTierRepository(pool).aggregate(range);
    expect(calls[0]?.text).toContain('FROM wa_status_events');
    expect(calls[0]?.text).toContain("latest_status <> 'failed'");
    expect(calls[0]?.values).toEqual([range.from, range.to]);
  });

  it('migration 006 adds nullable columns only (forward only, old rows stay unknown)', () => {
    const sql = readFileSync(resolve(__dirname, '../../migrations/006_status_business_number.sql'), 'utf8');
    expect(sql).toContain('-- migrate:up');
    expect(sql).toMatch(/ADD COLUMN business_number_id\s+text/);
    expect(sql).toMatch(/ADD COLUMN pricing_subtype\s+text/);
    expect(sql).not.toMatch(/NOT NULL|DEFAULT|DROP|UPDATE /);
  });
});
