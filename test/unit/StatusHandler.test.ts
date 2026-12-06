import { describe, expect, it } from 'vitest';
import { StatusHandler } from '../../src/application/handlers/StatusHandler';
import type { Envelope } from '../../src/domain/envelope';
import { InMemoryStatusEventRepository } from '../fakes/InMemoryStatusEventRepository';

const NOW = new Date('2026-11-05T12:00:00.000Z');

const payload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  wamid: 'wamid.OUT1',
  status: 'sent',
  timestamp: '2026-11-05T10:00:00.000Z',
  errorCodes: [],
  pricing: { type: 'regular', category: 'utility', pricingModel: 'PMP', billable: true },
  country: 'AR',
  ...overrides,
});

const envelope = (sourceId: string, body: Record<string, unknown> = payload()): Envelope => ({
  type: 'message.status',
  schemaVersion: 1,
  sourceId,
  payload: body,
});

const setup = () => {
  const repository = new InMemoryStatusEventRepository();
  return { repository, handler: new StatusHandler(repository, () => NOW) };
};

describe('StatusHandler', () => {
  it('stores a priced status keyed by wamid and acks it [S-MSG-1]', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('evt-1')]);
    expect(result).toEqual({ outcomes: [{ outcome: 'ack' }], inserted: 1 });
    expect(repository.rows.get('wamid.OUT1')).toEqual({
      sourceId: 'evt-1',
      wamid: 'wamid.OUT1',
      status: 'sent',
      occurredAt: new Date('2026-11-05T10:00:00.000Z'),
      billedAt: new Date('2026-11-05T10:00:00.000Z'),
      errorCodes: [],
      pricingType: 'regular',
      pricingCategory: 'utility',
      pricingModel: 'PMP',
      billable: true,
      country: 'AR',
      businessNumberId: null,
      pricingSubtype: null,
    });
  });

  it('stores a status without pricing as unknown (all null), never as zero cost [S-MSG-4]', async () => {
    const { repository, handler } = setup();
    await handler.handle([envelope('evt-2', payload({ wamid: 'wamid.2', pricing: null, country: null }))]);
    expect(repository.rows.get('wamid.2')).toMatchObject({
      pricingType: null,
      pricingCategory: null,
      pricingModel: null,
      billable: null,
      country: null,
      billedAt: null,
    });
  });

  it('merges sent -> delivered -> read into one row and keeps the pricing [S-MSG-12]', async () => {
    const { repository, handler } = setup();
    await handler.handle([envelope('e1')]);
    await handler.handle([envelope('e2', payload({ status: 'delivered', pricing: null, timestamp: '2026-11-05T10:00:05.000Z' }))]);
    await handler.handle([envelope('e3', payload({ status: 'read', pricing: null, timestamp: '2026-11-05T10:05:00.000Z' }))]);
    expect(repository.rows.size).toBe(1);
    expect(repository.rows.get('wamid.OUT1')).toMatchObject({
      status: 'read',
      pricingCategory: 'utility',
      sourceId: 'e1',
      occurredAt: new Date('2026-11-05T10:00:00.000Z'),
    });
  });

  it('replaying the whole sequence changes nothing [S-MSG-12, R-ING-2]', async () => {
    const { repository, handler } = setup();
    const sequence = [
      envelope('e1'),
      envelope('e2', payload({ status: 'delivered', pricing: null })),
      envelope('e3', payload({ status: 'read', pricing: null })),
    ];
    await handler.handle(sequence);
    const once = structuredClone([...repository.rows.values()]);
    const replay = await handler.handle(sequence);
    expect(replay.inserted).toBe(0);
    expect([...repository.rows.values()]).toEqual(once);
  });

  it('merges several events for the same wamid inside one batch (no double upsert)', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([
      envelope('e3', payload({ status: 'read', pricing: null })),
      envelope('e1'),
    ]);
    expect(result.outcomes).toEqual([{ outcome: 'ack' }, { outcome: 'ack' }]);
    expect(result.inserted).toBe(1);
    expect(repository.rows.get('wamid.OUT1')).toMatchObject({ status: 'read', pricingCategory: 'utility' });
  });

  it('keeps failed terminal and records the error codes', async () => {
    const { repository, handler } = setup();
    await handler.handle([
      envelope('f1', payload({ status: 'failed', pricing: null, errorCodes: [131026, '131047'] })),
      envelope('f2', payload({ status: 'read', pricing: null })),
    ]);
    expect(repository.rows.get('wamid.OUT1')).toMatchObject({ status: 'failed', errorCodes: ['131026', '131047'] });
  });

  it('defaults a missing timestamp to now', async () => {
    const { repository, handler } = setup();
    const { timestamp: _timestamp, ...noTimestamp } = payload();
    await handler.handle([envelope('t', noTimestamp)]);
    expect(repository.rows.get('wamid.OUT1')?.occurredAt).toEqual(NOW);
  });

  it.each([
    ['wamid', { wamid: '' }],
    ['status', { status: 42 }],
    ['timestamp', { timestamp: 'not-a-date' }],
    ['errorCodes', { errorCodes: 'oops' }],
    ['pricing', { pricing: 'oops' }],
    ['pricing', { pricing: { category: 'utility', billable: 'yes' } }],
    ['country', { country: 'Argentina' }],
    ['country', { country: '5491155550000' }],
  ])('dead-letters an invalid %s and keeps valid siblings [S-ING-6]', async (field, bad) => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('bad', payload(bad)), envelope('good', payload({ wamid: 'wamid.GOOD' }))]);
    expect(result.outcomes[0]).toEqual({ outcome: 'dead', reason: expect.stringContaining(field) });
    expect(result.outcomes[1]).toEqual({ outcome: 'ack' });
    expect([...repository.rows.keys()]).toEqual(['wamid.GOOD']);
  });

  it('never stores unexpected fields such as a recipient number', async () => {
    const { repository, handler } = setup();
    await handler.handle([envelope('p', payload({ recipient_id: '5491155550000', recipient: '+5491155550000' }))]);
    expect(JSON.stringify([...repository.rows.values()])).not.toContain('5491155550000');
  });

  it('propagates repository failures so the caller can retry [S-ING-7]', async () => {
    const { repository, handler } = setup();
    repository.failWith = new Error('connection refused');
    await expect(handler.handle([envelope('x')])).rejects.toThrow('connection refused');
  });
});
