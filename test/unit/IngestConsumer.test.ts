import { describe, expect, it, vi } from 'vitest';
import { RoutedHandler } from '../../src/application/handlers/RoutedHandler';
import { ANALYTICS_DLQ_STREAM, ANALYTICS_INGEST_GROUP, ANALYTICS_STREAM } from '../../src/application/streams/streamNames';
import { createIngestConsumer } from '../../src/application/streams/createIngestConsumer';
import { IngestBatchUseCase } from '../../src/application/use-cases/IngestBatchUseCase';
import { FakeStreamBus } from '../fakes/FakeStreamBus';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';

const payload = JSON.stringify({
  channel: 'whatsapp',
  conversationId: 'c'.repeat(64),
  matched: true,
  outcome: 'ok',
});

const setup = (groupStartId?: string) => {
  const bus = new FakeStreamBus();
  const repository = new InMemoryMessageEventRepository();
  const useCase = new IngestBatchUseCase({
    bus,
    handlers: { 'message.routed@1': new RoutedHandler(repository, () => new Date()) },
  });
  const consumer = createIngestConsumer({ bus, useCase, consumer: 'test', ...(groupStartId ? { groupStartId } : {}) });
  return { bus, repository, consumer };
};

describe('createIngestConsumer', () => {
  it('consumes analytics:events with the analytics-ingest group and persists once on redelivery after recovery [S-ING-7]', async () => {
    const { bus, repository, consumer } = setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await bus.add(ANALYTICS_STREAM, { payload });

    repository.failWith = new Error('db down');
    await consumer.poll();
    expect(bus.pendingCount(ANALYTICS_STREAM, ANALYTICS_INGEST_GROUP)).toBe(1);
    expect(repository.rows.size).toBe(0);

    repository.failWith = null;
    bus.advance(31_000);
    await consumer.poll();
    expect(bus.pendingCount(ANALYTICS_STREAM, ANALYTICS_INGEST_GROUP)).toBe(0);
    expect(repository.rows.size).toBe(1);
  });

  it('dead-letters a persistently failing entry on the 50th delivery, not before', async () => {
    const { bus, repository, consumer } = setup();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    repository.failWith = new Error('db down');
    await bus.add(ANALYTICS_STREAM, { payload });

    for (let delivery = 1; delivery <= 49; delivery++) {
      await consumer.poll();
      bus.advance(31_000);
    }
    expect(bus.entries(ANALYTICS_DLQ_STREAM)).toHaveLength(0);

    await consumer.poll();
    const dlq = bus.entries(ANALYTICS_DLQ_STREAM);
    expect(dlq).toHaveLength(1);
    expect(dlq[0]?.fields._reason).toBe('max_deliveries_exceeded');
    expect(bus.pendingCount(ANALYTICS_STREAM, ANALYTICS_INGEST_GROUP)).toBe(0);
  });

  it('starts the group at ANALYTICS_GROUP_START_ID so earlier entries are not replayed', async () => {
    const { bus, repository, consumer } = setup('2-0'); // fake ids are 1-0, 2-0, 3-0
    await bus.add(ANALYTICS_STREAM, { payload });
    await bus.add(ANALYTICS_STREAM, { payload });
    await bus.add(ANALYTICS_STREAM, { payload });
    await consumer.poll();
    expect([...repository.rows.keys()]).toEqual(['3-0']);
  });
});
