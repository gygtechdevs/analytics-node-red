import { afterEach, describe, expect, it, vi } from 'vitest';
import { RoutedHandler } from '../../src/application/handlers/RoutedHandler';
import type { StreamEntry } from '../../src/application/ports/IStreamBus';
import { ANALYTICS_DLQ_STREAM } from '../../src/application/streams/streamNames';
import { IngestBatchUseCase } from '../../src/application/use-cases/IngestBatchUseCase';
import { FakeStreamBus } from '../fakes/FakeStreamBus';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';

const HASH = 'b'.repeat(64);
const routedPayload = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({ channel: 'whatsapp', conversationId: HASH, matched: true, outcome: 'ok', ...overrides });

const entry = (id: string, fields: Record<string, string>): StreamEntry => ({ id, fields, deliveries: 1 });

const setup = () => {
  const bus = new FakeStreamBus();
  const repository = new InMemoryMessageEventRepository();
  const useCase = new IngestBatchUseCase({
    bus,
    handlers: { 'message.routed@1': new RoutedHandler(repository, () => new Date('2026-11-05T12:00:00Z')) },
  });
  return { bus, repository, useCase };
};

describe('IngestBatchUseCase', () => {
  afterEach(() => vi.restoreAllMocks());

  it('acks routed entries including legacy ones without type [S-ING-1, S-ING-3]', async () => {
    const { repository, useCase } = setup();
    const outcomes = await useCase.handle([
      entry('1-0', { payload: routedPayload() }),
      entry('2-0', { type: 'message.routed', schemaVersion: '1', eventId: 'evt-2', payload: routedPayload() }),
    ]);
    expect(outcomes).toEqual(['ack', 'ack']);
    expect([...repository.rows.keys()]).toEqual(['1-0', 'evt-2']);
  });

  it('dead-letters unknown type, unsupported version and bad JSON with the raw fields and reason [S-ING-4,5,6]', async () => {
    const { bus, repository, useCase } = setup();
    const outcomes = await useCase.handle([
      entry('1-0', { type: 'foo.bar', payload: '{}' }),
      entry('2-0', { type: 'message.status', schemaVersion: '99', payload: '{}' }),
      entry('3-0', { payload: '{broken' }),
      entry('4-0', { payload: routedPayload() }),
    ]);
    expect(outcomes).toEqual(['ack', 'ack', 'ack', 'ack']);
    const dlq = bus.entries(ANALYTICS_DLQ_STREAM);
    expect(dlq.map((e) => e.fields._reason)).toEqual([
      'unknown type',
      'unsupported schemaVersion',
      'invalid payload',
    ]);
    expect(dlq.map((e) => e.fields._originalId)).toEqual(['1-0', '2-0', '3-0']);
    expect(dlq[2]?.fields.payload).toBe('{broken');
    expect([...repository.rows.keys()]).toEqual(['4-0']);
  });

  it('dead-letters a routed payload that fails validation, keeping the other entries', async () => {
    const { bus, repository, useCase } = setup();
    await useCase.handle([
      entry('1-0', { payload: routedPayload({ conversationId: '5491155551234' }) }),
      entry('2-0', { payload: routedPayload() }),
    ]);
    expect(bus.entries(ANALYTICS_DLQ_STREAM)[0]?.fields._reason).toContain('conversationId');
    expect([...repository.rows.keys()]).toEqual(['2-0']);
  });

  it('dead-letters a known type that has no registered handler yet', async () => {
    const { bus, useCase } = setup();
    const outcomes = await useCase.handle([entry('1-0', { type: 'model.usage', payload: '{}' })]);
    expect(outcomes).toEqual(['ack']);
    expect(bus.entries(ANALYTICS_DLQ_STREAM)[0]?.fields._reason).toBe('no handler registered');
  });

  it('returns retry for entries of a failing handler without dead-lettering them [S-ING-7]', async () => {
    const { bus, repository, useCase } = setup();
    repository.failWith = new Error('db down');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const outcomes = await useCase.handle([
      entry('1-0', { payload: routedPayload() }),
      entry('2-0', { type: 'foo.bar', payload: '{}' }),
    ]);
    expect(outcomes).toEqual(['retry', 'ack']);
    expect(bus.entries(ANALYTICS_DLQ_STREAM).map((e) => e.fields._originalId)).toEqual(['2-0']);
  });

  it('logs one ingest.batch line with entries, inserted, duplicates, dead and retry', async () => {
    const { useCase } = setup();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await useCase.handle([entry('1-0', { payload: routedPayload() })]);
    await useCase.handle([
      entry('1-0', { payload: routedPayload() }),
      entry('2-0', { type: 'foo.bar', payload: '{}' }),
    ]);
    const lines = log.mock.calls.map(([l]) => JSON.parse(String(l)) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ event: 'ingest.batch', entries: 1, inserted: 1, duplicates: 0, dead: 0, retry: 0 });
    expect(lines[1]).toMatchObject({ event: 'ingest.batch', entries: 2, inserted: 0, duplicates: 1, dead: 1, retry: 0 });
  });
});
