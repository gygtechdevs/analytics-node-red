import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';

const status = {
  stream: 'analytics:events',
  group: 'analytics-ingest',
  exists: true as const,
  consumers: 1,
  pending: 0,
  lag: 3,
  lastDeliveredId: '5-0',
};

const app = (read: (stream: string, group: string) => Promise<typeof status> = async () => status) =>
  createApp({
    internalSecret: 's3cret',
    statusReader: { read },
    jwtSecret: 'jwt-s3cret',
    analytics: new AnalyticsUseCases(new InMemoryMessageEventRepository(), () => new Date('2026-05-31T10:00:00.000Z')),
    ...priceDeps().deps,
  });

describe('GET /health', () => {
  it('is public and returns ok', async () => {
    const res = await request(app()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
  });
});

describe('GET /internal/ingest/status', () => {
  it('rejects a missing or wrong X-Internal-Secret with 401', async () => {
    expect((await request(app()).get('/internal/ingest/status')).status).toBe(401);
    const wrong = await request(app()).get('/internal/ingest/status').set('X-Internal-Secret', 'nope');
    expect(wrong.status).toBe(401);
  });

  it('returns the analytics-ingest group status for the right secret', async () => {
    let asked: [string, string] | null = null;
    const res = await request(
      app(async (...args: [string, string]) => {
        asked = args;
        return status;
      })
    )
      .get('/internal/ingest/status')
      .set('X-Internal-Secret', 's3cret');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(status);
    expect(asked).toEqual(['analytics:events', 'analytics-ingest']);
  });

  it('returns 503 when Redis cannot be queried', async () => {
    const res = await request(
      app(async () => {
        throw new Error('ECONNREFUSED');
      })
    )
      .get('/internal/ingest/status')
      .set('X-Internal-Secret', 's3cret');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'redis unavailable' });
  });
});

describe('unknown routes', () => {
  it('returns 404 JSON', async () => {
    const res = await request(app()).get('/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'not found' });
  });
});
