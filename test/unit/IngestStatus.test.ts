import { InMemoryHandoffRepository } from '../fakes/InMemoryHandoffRepository';
import { describe, expect, it } from 'vitest';
import { createHandlerRegistry } from '../../src/application/handlers/createHandlerRegistry';
import type { StreamEntry } from '../../src/application/ports/IStreamBus';
import { ANALYTICS_DLQ_STREAM } from '../../src/application/streams/streamNames';
import { IngestBatchUseCase } from '../../src/application/use-cases/IngestBatchUseCase';
import { FakeStreamBus } from '../fakes/FakeStreamBus';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { InMemoryModelUsageRepository } from '../fakes/InMemoryModelUsageRepository';
import { InMemoryStatusEventRepository } from '../fakes/InMemoryStatusEventRepository';

const statusFields = (eventId: string, overrides: Record<string, unknown> = {}): Record<string, string> => ({
  type: 'message.status',
  schemaVersion: '1',
  eventId,
  payload: JSON.stringify({
    wamid: 'wamid.OUT1',
    status: 'sent',
    timestamp: '2026-11-05T10:00:00.000Z',
    errorCodes: [],
    pricing: { type: 'regular', category: 'utility', pricingModel: 'PMP', billable: true },
    country: 'AR',
    ...overrides,
  }),
});

const entry = (id: string, fields: Record<string, string>): StreamEntry => ({ id, fields, deliveries: 1 });

const setup = () => {
  const bus = new FakeStreamBus();
  const statusEvents = new InMemoryStatusEventRepository();
  const useCase = new IngestBatchUseCase({
    bus,
    handlers: createHandlerRegistry({ handoffEvents: new InMemoryHandoffRepository(),
      messageEvents: new InMemoryMessageEventRepository(),
      statusEvents,
      usageEvents: new InMemoryModelUsageRepository(),
      now: () => new Date('2026-11-05T12:00:00Z'),
    }),
  });
  return { bus, statusEvents, useCase };
};

describe('message.status through the ingest dispatcher [S-MSG-12, S-ING-5]', () => {
  it('routes message.status v1 entries to the status handler and acks them', async () => {
    const { statusEvents, useCase } = setup();
    const outcomes = await useCase.handle([
      entry('1-0', statusFields('e1')),
      entry('2-0', statusFields('e2', { status: 'delivered', pricing: null })),
    ]);
    expect(outcomes).toEqual(['ack', 'ack']);
    expect(statusEvents.rows.get('wamid.OUT1')).toMatchObject({ status: 'delivered', pricingCategory: 'utility' });
  });

  it('a DLQ replay under a NEW stream id with the same eventId changes nothing [C6]', async () => {
    const { statusEvents, useCase } = setup();
    await useCase.handle([entry('1-0', statusFields('e1'))]);
    const before = structuredClone([...statusEvents.rows.values()]);
    const outcomes = await useCase.handle([entry('999-0', statusFields('e1'))]);
    expect(outcomes).toEqual(['ack']);
    expect(statusEvents.rows.size).toBe(1);
    expect([...statusEvents.rows.values()]).toEqual(before);
  });

  it('keeps the row when delivered arrives before sent (out of order)', async () => {
    const { statusEvents, useCase } = setup();
    await useCase.handle([entry('2-0', statusFields('e2', { status: 'delivered', pricing: null, timestamp: '2026-11-05T10:00:05.000Z' }))]);
    await useCase.handle([entry('1-0', statusFields('e1'))]);
    expect(statusEvents.rows.get('wamid.OUT1')).toMatchObject({
      status: 'delivered',
      pricingCategory: 'utility',
      billable: true,
      sourceId: 'e1',
    });
  });

  it('dead-letters a malformed status and unsupported schemaVersion without blocking siblings', async () => {
    const { bus, statusEvents, useCase } = setup();
    const outcomes = await useCase.handle([
      entry('1-0', statusFields('bad', { country: '5491155550000' })),
      entry('2-0', { ...statusFields('v99'), schemaVersion: '99' }),
      entry('3-0', statusFields('ok', { wamid: 'wamid.GOOD' })),
    ]);
    expect(outcomes).toEqual(['ack', 'ack', 'ack']);
    // Envelope failures are dead-lettered while dispatching, handler failures afterwards.
    expect(bus.entries(ANALYTICS_DLQ_STREAM).map((e) => e.fields._reason)).toEqual([
      'unsupported schemaVersion',
      expect.stringContaining('country'),
    ]);
    expect([...statusEvents.rows.keys()]).toEqual(['wamid.GOOD']);
  });

  it('leaves entries pending (retry) when the database is down, then converges on redelivery [S-ING-7]', async () => {
    const { statusEvents, useCase } = setup();
    statusEvents.failWith = new Error('connection refused');
    expect(await useCase.handle([entry('1-0', statusFields('e1'))])).toEqual(['retry']);
    statusEvents.failWith = null;
    expect(await useCase.handle([entry('1-0', statusFields('e1'))])).toEqual(['ack']);
    expect(statusEvents.rows.size).toBe(1);
  });
});
