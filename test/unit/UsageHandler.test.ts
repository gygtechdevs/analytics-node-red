import { InMemoryHandoffRepository } from '../fakes/InMemoryHandoffRepository';
import { describe, expect, it } from 'vitest';
import { createHandlerRegistry } from '../../src/application/handlers/createHandlerRegistry';
import { UsageHandler } from '../../src/application/handlers/UsageHandler';
import type { StreamEntry } from '../../src/application/ports/IStreamBus';
import { ANALYTICS_DLQ_STREAM } from '../../src/application/streams/streamNames';
import { IngestBatchUseCase } from '../../src/application/use-cases/IngestBatchUseCase';
import type { Envelope } from '../../src/domain/envelope';
import { FakeStreamBus } from '../fakes/FakeStreamBus';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { InMemoryModelUsageRepository } from '../fakes/InMemoryModelUsageRepository';
import { InMemoryStatusEventRepository } from '../fakes/InMemoryStatusEventRepository';

const NOW = new Date('2026-11-22T12:00:00.000Z');

const payload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  occurredAt: '2026-11-22T10:00:00.000Z',
  modelId: 'amazon.nova-micro-v1:0',
  purpose: 'disambiguate',
  status: 'ok',
  inputTokens: 1000,
  outputTokens: 500,
  latencyMs: 120,
  ...overrides,
});

const envelope = (sourceId: string, body: Record<string, unknown> = payload()): Envelope => ({
  type: 'model.usage',
  schemaVersion: 1,
  sourceId,
  payload: body,
});

const setup = () => {
  const repository = new InMemoryModelUsageRepository();
  return { repository, handler: new UsageHandler(repository, () => NOW) };
};

describe('UsageHandler [S-MOD-5, S-MOD-8, R-MOD-8]', () => {
  it('stores a usage event keyed by the producer eventId and acks it', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('evt-1')]);
    expect(result).toEqual({ outcomes: [{ outcome: 'ack' }], inserted: 1 });
    expect(repository.rows.get('evt-1')).toEqual({
      sourceId: 'evt-1',
      occurredAt: new Date('2026-11-22T10:00:00.000Z'),
      modelId: 'amazon.nova-micro-v1:0',
      purpose: 'disambiguate',
      status: 'ok',
      inputTokens: 1000,
      outputTokens: 500,
      latencyMs: 120,
    });
  });

  it('keeps missing token counts as null (unknown), never 0, and defaults occurredAt to now', async () => {
    const { repository, handler } = setup();
    await handler.handle([
      envelope('evt-2', payload({ occurredAt: undefined, inputTokens: null, outputTokens: undefined, latencyMs: null, status: 'error' })),
    ]);
    expect(repository.rows.get('evt-2')).toMatchObject({
      occurredAt: NOW,
      status: 'error',
      inputTokens: null,
      outputTokens: null,
      latencyMs: null,
    });
  });

  it('stores nothing but the allow-listed fields, even if the payload carries extra content', async () => {
    const { repository, handler } = setup();
    await handler.handle([envelope('evt-3', payload({ text: 'hola mi saldo', prompt: 'x', messages: [{ text: 'y' }] }))]);
    expect(Object.keys(repository.rows.get('evt-3') as object).sort()).toEqual(
      ['inputTokens', 'latencyMs', 'modelId', 'occurredAt', 'outputTokens', 'purpose', 'sourceId', 'status'],
    );
    expect(JSON.stringify([...repository.rows.values()])).not.toContain('saldo');
  });

  it('accepts any well-formed purpose and model id (inference profile ids included)', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([
      envelope('a', payload({ purpose: 'example_embed', modelId: 'amazon.titan-embed-text-v2:0', outputTokens: 0 })),
      envelope('b', payload({ purpose: 'classify', modelId: 'us.amazon.nova-micro-v1:0' })),
    ]);
    expect(result.outcomes).toEqual([{ outcome: 'ack' }, { outcome: 'ack' }]);
    expect(repository.rows.get('b')?.modelId).toBe('us.amazon.nova-micro-v1:0');
  });

  it.each([
    ['modelId missing', { modelId: undefined }, /modelId/],
    ['modelId with spaces', { modelId: 'amazon nova' }, /modelId/],
    ['modelId too long', { modelId: 'a'.repeat(201) }, /modelId/],
    ['purpose not an identifier', { purpose: 'Classify Me!' }, /purpose/],
    ['purpose missing', { purpose: undefined }, /purpose/],
    ['status unknown', { status: 'partial' }, /status/],
    ['negative tokens', { inputTokens: -1 }, /inputTokens/],
    ['fractional tokens', { outputTokens: 1.5 }, /outputTokens/],
    ['string tokens', { inputTokens: '1000' }, /inputTokens/],
    ['absurd tokens', { inputTokens: 1e12 }, /inputTokens/],
    ['negative latency', { latencyMs: -5 }, /latencyMs/],
    ['bad date', { occurredAt: 'yesterday' }, /occurredAt/],
    ['non-string date', { occurredAt: 1700000000 }, /occurredAt/],
  ])('dead-letters an invalid payload: %s', async (_name, overrides, reason) => {
    const { repository, handler } = setup();
    const result = await handler.handle([envelope('bad', payload(overrides))]);
    expect(result.inserted).toBe(0);
    expect(result.outcomes).toHaveLength(1);
    const outcome = result.outcomes[0]!;
    expect(outcome.outcome).toBe('dead');
    expect(outcome.outcome === 'dead' && outcome.reason).toMatch(reason);
    expect(repository.rows.size).toBe(0);
  });

  it('isolates a bad entry: valid neighbours are still stored', async () => {
    const { repository, handler } = setup();
    const result = await handler.handle([
      envelope('ok-1'),
      envelope('bad', payload({ status: 'nope' })),
      envelope('ok-2', payload({ inputTokens: 5 })),
    ]);
    expect(result.outcomes.map((o) => o.outcome)).toEqual(['ack', 'dead', 'ack']);
    expect([...repository.rows.keys()]).toEqual(['ok-1', 'ok-2']);
  });

  it('is idempotent: the same eventId inserts once (replay does not duplicate)', async () => {
    const { repository, handler } = setup();
    expect((await handler.handle([envelope('dup')])).inserted).toBe(1);
    const again = await handler.handle([envelope('dup')]);
    expect(again).toEqual({ outcomes: [{ outcome: 'ack' }], inserted: 0 });
    expect(repository.rows.size).toBe(1);
  });

  it('lets a database failure propagate so the entries are redelivered', async () => {
    const { repository, handler } = setup();
    repository.failWith = new Error('db down');
    await expect(handler.handle([envelope('x')])).rejects.toThrow('db down');
  });
});

describe('model.usage through the ingest dispatcher [R-ING-3, S-ING-7]', () => {
  const usageFields = (eventId: string, overrides: Record<string, unknown> = {}): Record<string, string> => ({
    type: 'model.usage',
    schemaVersion: '1',
    eventId,
    payload: JSON.stringify(payload(overrides)),
  });
  const entry = (id: string, fields: Record<string, string>): StreamEntry => ({ id, fields, deliveries: 1 });
  const dispatcher = () => {
    const bus = new FakeStreamBus();
    const usageEvents = new InMemoryModelUsageRepository();
    const useCase = new IngestBatchUseCase({
      bus,
      handlers: createHandlerRegistry({ handoffEvents: new InMemoryHandoffRepository(),
        messageEvents: new InMemoryMessageEventRepository(),
        statusEvents: new InMemoryStatusEventRepository(),
        usageEvents,
        now: () => NOW,
      }),
    });
    return { bus, usageEvents, useCase };
  };

  it('registers model.usage@1 next to the existing handlers, keyed type@schemaVersion', () => {
    const registry = createHandlerRegistry({ handoffEvents: new InMemoryHandoffRepository(),
      messageEvents: new InMemoryMessageEventRepository(),
      statusEvents: new InMemoryStatusEventRepository(),
      usageEvents: new InMemoryModelUsageRepository(),
      now: () => NOW,
    });
    expect(Object.keys(registry)).toEqual(
      expect.arrayContaining(['message.routed@1', 'message.reply@1', 'message.status@1', 'model.usage@1', 'session.feedback@1']),
    );
    expect(registry['model.usage@1']).toBeInstanceOf(UsageHandler);
  });

  it('a DLQ replay under a NEW stream id with the same eventId changes nothing [C6]', async () => {
    const { usageEvents, useCase } = dispatcher();
    expect(await useCase.handle([entry('1-0', usageFields('e1'))])).toEqual(['ack']);
    const before = structuredClone([...usageEvents.rows.values()]);
    expect(await useCase.handle([entry('999-0', usageFields('e1'))])).toEqual(['ack']);
    expect(usageEvents.rows.size).toBe(1);
    expect([...usageEvents.rows.values()]).toEqual(before);
  });

  it('dead-letters an unsupported model.usage schemaVersion and an invalid payload, acking both', async () => {
    const { bus, usageEvents, useCase } = dispatcher();
    const outcomes = await useCase.handle([
      entry('1-0', { ...usageFields('e1'), schemaVersion: '99' }),
      entry('2-0', usageFields('e2', { status: 'bogus' })),
      entry('3-0', usageFields('e3')),
    ]);
    // Dead-lettered entries are acked once parked in the DLQ (envelope failures first, then handler failures).
    expect(outcomes).toEqual(['ack', 'ack', 'ack']);
    expect(usageEvents.rows.size).toBe(1);
    expect(bus.entries(ANALYTICS_DLQ_STREAM).map((e) => e.fields._reason)).toEqual([
      'unsupported schemaVersion',
      expect.stringContaining('status'),
    ]);
  });

  it('a database outage leaves the entries for redelivery (retry), then converges to one row', async () => {
    const { usageEvents, useCase } = dispatcher();
    usageEvents.failWith = new Error('db down');
    expect(await useCase.handle([entry('1-0', usageFields('e1'))])).toEqual(['retry']);
    usageEvents.failWith = null;
    expect(await useCase.handle([entry('1-0', usageFields('e1'))])).toEqual(['ack']);
    expect(usageEvents.rows.size).toBe(1);
  });
});
