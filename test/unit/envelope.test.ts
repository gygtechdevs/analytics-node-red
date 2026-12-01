import { describe, expect, it } from 'vitest';
import { parseEnvelope } from '../../src/domain/envelope';

const entry = (fields: Record<string, string>, id = '1700-0') => ({ id, fields });
const PAYLOAD = JSON.stringify({ channel: 'whatsapp' });

describe('parseEnvelope', () => {
  it('treats an entry without type as message.routed v1 keyed by the stream id [S-ING-3]', () => {
    const result = parseEnvelope(entry({ payload: PAYLOAD }));
    expect(result).toEqual({
      ok: true,
      envelope: {
        type: 'message.routed',
        schemaVersion: 1,
        sourceId: '1700-0',
        payload: { channel: 'whatsapp' },
      },
    });
  });

  it('uses the envelope eventId as the idempotency key when present (eventId ?? entry.id)', () => {
    const result = parseEnvelope(
      entry({ type: 'message.routed', schemaVersion: '1', eventId: 'evt-123', payload: PAYLOAD }, '1700-9')
    );
    expect(result).toMatchObject({ ok: true, envelope: { sourceId: 'evt-123' } });
    const blank = parseEnvelope(entry({ eventId: '  ', payload: PAYLOAD }, '1700-9'));
    expect(blank).toMatchObject({ ok: true, envelope: { sourceId: '1700-9' } });
  });

  it('accepts every known type at schemaVersion 1', () => {
    for (const type of ['message.routed', 'message.status', 'model.usage']) {
      expect(parseEnvelope(entry({ type, schemaVersion: '1', payload: PAYLOAD }))).toMatchObject({
        ok: true,
        envelope: { type, schemaVersion: 1 },
      });
    }
  });

  it('rejects an unknown type [S-ING-4]', () => {
    expect(parseEnvelope(entry({ type: 'foo.bar', payload: PAYLOAD }))).toEqual({
      ok: false,
      reason: 'unknown type',
    });
  });

  it('rejects an unsupported schemaVersion [S-ING-5]', () => {
    expect(parseEnvelope(entry({ type: 'message.status', schemaVersion: '99', payload: PAYLOAD }))).toEqual({
      ok: false,
      reason: 'unsupported schemaVersion',
    });
    expect(parseEnvelope(entry({ schemaVersion: 'abc', payload: PAYLOAD }))).toEqual({
      ok: false,
      reason: 'unsupported schemaVersion',
    });
  });

  it('rejects unparseable or non-object payloads [S-ING-6]', () => {
    expect(parseEnvelope(entry({ payload: '{not json' }))).toEqual({ ok: false, reason: 'invalid payload' });
    expect(parseEnvelope(entry({ payload: '[1,2]' }))).toEqual({ ok: false, reason: 'invalid payload' });
    expect(parseEnvelope(entry({}))).toEqual({ ok: false, reason: 'invalid payload' });
  });
});
