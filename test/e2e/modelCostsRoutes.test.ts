import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import type { NewModelUsageEvent } from '../../src/domain/repositories/ModelUsageRepository';
import { SEED_BEDROCK_PRICES } from '../fakes/InMemoryBedrockPriceRepository';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';

const SECRET = 'jwt-s3cret';
const token = (permissions: string[]): string =>
  `Bearer ${jwt.sign({ permissions }, SECRET, { algorithm: 'HS256', subject: 'u1', expiresIn: 900 })}`;
const READER = token(['READ']); // any valid JWT may read costs

let n = 0;
const event = (overrides: Partial<NewModelUsageEvent> = {}): NewModelUsageEvent => ({
  sourceId: `evt-${(n += 1)}`,
  occurredAt: new Date('2026-11-10T10:00:00.000Z'),
  modelId: 'amazon.nova-micro-v1:0',
  purpose: 'disambiguate',
  status: 'ok',
  inputTokens: 1000,
  outputTokens: 500,
  latencyMs: 100,
  ...overrides,
});

async function appWith(events: NewModelUsageEvent[]) {
  const { deps } = priceDeps([], undefined, { events, prices: SEED_BEDROCK_PRICES });
  return createApp({
    internalSecret: 's',
    statusReader: { read: async () => ({}) as never },
    jwtSecret: SECRET,
    analytics: new AnalyticsUseCases(new InMemoryMessageEventRepository(), () => new Date('2026-11-22T10:00:00.000Z')),
    ...deps,
  });
}
const RANGE = '?from=2026-11-01&to=2026-11-30';

describe('GET /costs/by-model [R-MOD-6, R-MOD-7]', () => {
  it('requires a valid token (401) but not the ADMIN permission', async () => {
    const app = await appWith([event()]);
    expect((await request(app).get(`/costs/by-model${RANGE}`)).status).toBe(401);
    expect((await request(app).get(`/costs/by-model${RANGE}`).set('Authorization', 'Bearer nope')).status).toBe(401);
    expect((await request(app).get(`/costs/by-model${RANGE}`).set('Authorization', READER)).status).toBe(200);
  });

  it('rejects an invalid date range with the standard 400 body', async () => {
    const res = await request(await appWith([])).get('/costs/by-model?from=2026-11-30&to=2026-11-01').set('Authorization', READER);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'from must not be after to' });
  });

  it('returns 200 with an empty list and usageRecorded:false when nothing was recorded [S-MOD-7]', async () => {
    const res = await request(await appWith([])).get(`/costs/by-model${RANGE}`).set('Authorization', READER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ currency: 'USD', basis: 'list_rate', usageRecorded: false, totalUsd: 0, unknownCalls: 0, models: [] });
  });

  it('prices recorded usage from the seeded Bedrock prices [S-MOD-1,2]', async () => {
    const app = await appWith([
      event(),
      event({ modelId: 'amazon.titan-embed-text-v2:0', purpose: 'classify', inputTokens: 2000, outputTokens: 0 }),
    ]);
    const res = await request(app).get(`/costs/by-model${RANGE}`).set('Authorization', READER);
    expect(res.body.usageRecorded).toBe(true);
    expect(res.body.totalUsd).toBe(0.000145);
    expect(res.body.models).toEqual([
      { modelId: 'amazon.nova-micro-v1:0', purpose: 'disambiguate', calls: 1, failedCalls: 0, unknownCalls: 0, inputTokens: 1000, outputTokens: 500, usd: 0.000105 },
      { modelId: 'amazon.titan-embed-text-v2:0', purpose: 'classify', calls: 1, failedCalls: 0, unknownCalls: 0, inputTokens: 2000, outputTokens: 0, usd: 0.00004 },
    ]);
  });

  it('reports usd null (unknown), not 0, for a model without a price row [S-MOD-8]', async () => {
    const res = await request(await appWith([event({ modelId: 'amazon.nova-lite-v1:0' })])).get(`/costs/by-model${RANGE}`).set('Authorization', READER);
    expect(res.body.models[0]).toMatchObject({ modelId: 'amazon.nova-lite-v1:0', usd: null, unknownCalls: 1 });
    expect(res.body.totalUsd).toBe(0);
    expect(res.body.unknownCalls).toBe(1);
  });

  it('is read-only: POST is not served', async () => {
    const res = await request(await appWith([])).post('/costs/by-model').set('Authorization', READER);
    expect(res.status).toBe(404);
  });
});

describe('model costs inside /costs/summary and /costs/daily', () => {
  it('summary.models carries the usage block and totalUsd includes it', async () => {
    const app = await appWith([event()]);
    const res = await request(app).get(`/costs/summary${RANGE}`).set('Authorization', READER);
    expect(res.body.models).toEqual({ usageRecorded: true, usd: 0.000105, calls: 1, failedCalls: 0, unknownCalls: 0, inputTokens: 1000, outputTokens: 500 });
    expect(res.body.totalUsd).toBe(0.000105);
  });

  it('summary.models is present but marked unrecorded with no usage (not null, not an error)', async () => {
    const res = await request(await appWith([])).get(`/costs/summary${RANGE}`).set('Authorization', READER);
    expect(res.body.models).toMatchObject({ usageRecorded: false, usd: 0, calls: 0 });
  });

  it('daily exposes modelUsd and modelUnknown per day', async () => {
    const res = await request(await appWith([event()])).get('/costs/daily?from=2026-11-10&to=2026-11-10').set('Authorization', READER);
    expect(res.body).toEqual([
      { date: '2026-11-10', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0.000105, modelUnknown: 0, totalUsd: 0.000105 },
    ]);
  });
});
