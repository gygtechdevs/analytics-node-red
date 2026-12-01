import { afterEach, describe, expect, it, vi } from 'vitest';
import { logError, logInfo, logWarn } from '../../src/shared/logger';

function capture(method: 'log' | 'warn' | 'error'): () => Array<Record<string, unknown>> {
  const spy = vi.spyOn(console, method).mockImplementation(() => undefined);
  return () => spy.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
}

describe('logger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('writes one JSON line with level, event, timestamp and fields', () => {
    const lines = capture('log');
    logInfo('ingest.batch', { entries: 3, inserted: 2 });
    const [line] = lines();
    expect(line).toMatchObject({ level: 'info', event: 'ingest.batch', entries: 3, inserted: 2 });
    expect(typeof line?.ts).toBe('string');
  });

  it('routes warnings and errors to their own console methods', () => {
    const warns = capture('warn');
    const errors = capture('error');
    logWarn('stream.dead_letter', { id: '1-0' });
    logError('stream.poll_failed', new Error('boom'), { stream: 'analytics:events' });
    expect(warns()[0]).toMatchObject({ level: 'warn', event: 'stream.dead_letter', id: '1-0' });
    expect(errors()[0]).toMatchObject({
      level: 'error',
      event: 'stream.poll_failed',
      error: 'boom',
      stream: 'analytics:events',
    });
  });

  it('redacts secret-looking keys and keeps harmless ones', () => {
    const lines = capture('log');
    logInfo('config.loaded', { jwtSecret: 'abc', authorization: 'Bearer x', apiKey: 'k', port: 4004 });
    const [line] = lines();
    expect(line).toMatchObject({ jwtSecret: '***', authorization: '***', apiKey: '***', port: 4004 });
  });

  it('never prints phone-like keys in clear', () => {
    const lines = capture('log');
    logInfo('x', { phone: '5491155551234', recipient: '5491155551234', channel: 'whatsapp' });
    expect(lines()[0]).toMatchObject({ phone: '***', recipient: '***', channel: 'whatsapp' });
  });
});
