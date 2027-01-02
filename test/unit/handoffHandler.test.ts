import { describe, expect, it } from 'vitest';
import { createHandoffHandlers } from '../../src/application/handlers/HandoffHandler';
import { parseEnvelope, type AnalyticsEventType, type Envelope } from '../../src/domain/envelope';
import { InMemoryHandoffRepository } from '../fakes/InMemoryHandoffRepository';

const conversationId = 'c'.repeat(64);
const occurredAt = '2026-06-08T10:00:00.000Z';
const origin = { occurredAt, channel: 'whatsapp', sourceKey: '111111', conversationId };

const VALID: Record<string, Record<string, unknown>> = {
  'handoff.requested': { handoffId: 'h1', ...origin, derivationId: 'd1', groupId: 'claims', intent: 'saldo', tags: ['a'] },
  'handoff.rejected': { requestId: 'r1', ...origin, reason: 'out_of_hours' },
  'handoff.assigned': { handoffId: 'h1', occurredAt, groupId: 'claims', advisorKey: 'advisor-001', mode: 'manual' },
  'handoff.first_response': { handoffId: 'h1', occurredAt, advisorKey: 'advisor-001' },
  'handoff.transferred': { handoffId: 'h1', newHandoffId: 'h2', occurredAt, groupId: 'sales' },
  'handoff.closed': { handoffId: 'h1', occurredAt, resolution: 'finished' },
  'handoff.expired': { handoffId: 'h1', occurredAt },
  'handoff.message': { messageKey: 'm1', ...origin, sender: 'client' },
};

const envelope = (type: string, payload: Record<string, unknown>, sourceId = 'e1'): Envelope => ({
  type: type as AnalyticsEventType,
  schemaVersion: 1,
  sourceId,
  payload,
});

const run = async (type: string, payloads: Record<string, unknown>[], repository = new InMemoryHandoffRepository()) => {
  const handler = createHandoffHandlers(repository)[`${type}@1`]!;
  const result = await handler.handle(payloads.map((p, i) => envelope(type, p, `e${i}`)));
  return { repository, result };
};

const stored = (repository: InMemoryHandoffRepository) => [...repository.events.values(), ...repository.messages.values()];

describe('handoff.* v1', () => {
  it.each(Object.keys(VALID))('%s is a supported envelope type with a registered handler', (type) => {
    const parsed = parseEnvelope({
      id: '1-0',
      fields: { type, schemaVersion: '1', eventId: 'x', payload: JSON.stringify(VALID[type]) },
    });
    expect(parsed.ok).toBe(true);
    expect(createHandoffHandlers(new InMemoryHandoffRepository())[`${type}@1`]).toBeDefined();
  });

  it.each(Object.keys(VALID))('%s: stores a valid payload once, however often it is replayed', async (type) => {
    const { repository, result } = await run(type, [VALID[type]!]);
    expect(result).toEqual({ outcomes: [{ outcome: 'ack' }], inserted: 1 });
    expect((await run(type, [VALID[type]!], repository)).result.inserted).toBe(0);
    expect(stored(repository)).toHaveLength(1);
  });

  it('keeps the dimensions of a request', async () => {
    const { repository } = await run('handoff.requested', [VALID['handoff.requested']!]);
    expect(stored(repository)[0]).toMatchObject({
      type: 'requested',
      handoffId: 'h1',
      channel: 'whatsapp',
      sourceKey: '111111',
      conversationId,
      groupId: 'claims',
      derivationId: 'd1',
      intent: 'saldo',
      tags: ['a'],
      occurredAt: new Date(occurredAt),
    });
  });

  it('drops an unusable optional sourceKey or derivationId instead of losing the request', async () => {
    const { repository, result } = await run('handoff.requested', [
      { ...VALID['handoff.requested'], sourceKey: 'not a number', derivationId: 'two words' },
    ]);
    expect(result.outcomes[0]?.outcome).toBe('ack');
    expect(stored(repository)[0]).toMatchObject({ sourceKey: null, derivationId: null });
  });

  it.each<[string, Record<string, unknown>, string | null]>([
    ['handoff.closed', {}, null],
    ['handoff.closed', { resolution: 'live_unavailable' }, 'live_unavailable'],
    ['handoff.expired', {}, null],
    ['handoff.expired', { reason: 'live_unavailable' }, 'live_unavailable'],
  ])('%s %o is stored with reason %s', async (type, over, reason) => {
    const { repository, result } = await run(type, [{ ...VALID[type], ...over }]);
    expect(result.outcomes[0]?.outcome).toBe('ack');
    expect(stored(repository)[0]).toMatchObject({ reason });
  });

  it('dedupes messages by messageKey, not only by eventId', async () => {
    const { result } = await run('handoff.message', [VALID['handoff.message']!, VALID['handoff.message']!]);
    expect(result.inserted).toBe(1);
  });

  it.each<[string, string, Record<string, unknown>]>([
    ['handoff.requested', 'missing handoffId', { handoffId: undefined }],
    ['handoff.requested', 'raw conversation id', { conversationId: '5491155556666' }],
    ['handoff.requested', 'bad channel', { channel: 'What App' }],
    ['handoff.requested', 'missing groupId', { groupId: undefined }],
    ['handoff.requested', 'oversized intent', { intent: 'x'.repeat(121) }],
    ['handoff.requested', 'too many tags', { tags: Array(11).fill('t') }],
    ['handoff.requested', 'date without time', { occurredAt: '2026-06-08' }],
    ['handoff.requested', 'time without offset', { occurredAt: '2026-06-08T10:00:00' }],
    ['handoff.requested', 'missing occurredAt', { occurredAt: undefined }],
    ['handoff.rejected', 'missing requestId', { requestId: undefined }],
    ['handoff.rejected', 'unknown reason', { reason: 'busy' }],
    ['handoff.assigned', 'advisor email', { advisorKey: 'ana@example.com' }],
    ['handoff.assigned', 'advisor name', { advisorKey: 'Ana Perez' }],
    ['handoff.assigned', 'unknown mode', { mode: 'other' }],
    ['handoff.assigned', 'bad groupId', { groupId: 'two words' }],
    ['handoff.first_response', 'missing advisorKey', { advisorKey: undefined }],
    ['handoff.transferred', 'missing newHandoffId', { newHandoffId: undefined }],
    ['handoff.transferred', 'transfer to itself', { newHandoffId: 'h1' }],
    ['handoff.transferred', 'missing groupId', { groupId: undefined }],
    ['handoff.closed', 'unknown resolution', { resolution: 'abandoned' }],
    ['handoff.expired', 'missing handoffId', { handoffId: undefined }],
    ['handoff.expired', 'unknown reason', { reason: 'timeout' }],
    ['handoff.expired', 'null reason', { reason: null }],
    ['handoff.message', 'a WhatsApp message id as key', { messageKey: 'wamid.HBgNNTQ5' }],
    ['handoff.message', 'unknown sender', { sender: 'bot' }],
    ['handoff.message', 'raw conversation id', { conversationId: '5491155556666' }],
  ])('%s dead-letters %s', async (type, _name, over) => {
    const { repository, result } = await run(type, [{ ...VALID[type], ...over }]);
    expect(result.outcomes[0]?.outcome).toBe('dead');
    expect(stored(repository)).toHaveLength(0);
  });

  it('propagates a database failure so the entry is redelivered', async () => {
    const repository = new InMemoryHandoffRepository();
    repository.failWith = new Error('db down');
    await expect(run('handoff.closed', [VALID['handoff.closed']!], repository)).rejects.toThrow('db down');
  });
});
