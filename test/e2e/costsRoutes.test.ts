import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import type { CostGroup } from '../../src/domain/metaCost';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';
import { syntheticCsv } from '../fixtures/rateCardFixtures';

const SECRET = 'jwt-s3cret';
const token = (permissions: string[]): string =>
  `Bearer ${jwt.sign({ permissions }, SECRET, { algorithm: 'HS256', subject: 'u1', expiresIn: 900 })}`;
const ADMIN = token(['ADMIN']);
const READER = token(['READ']); // any valid JWT may read costs

const group = (overrides: Partial<CostGroup> = {}): CostGroup => ({
  day: '2026-11-05',
  country: 'AR',
  category: 'utility',
  pricingType: 'regular',
  billable: true,
  messages: 1,
  ...overrides,
});

/** SYNTHETIC rate card (test-only values: Argentina utility 0.0022, marketing 0.0111). */
async function appWith(groups: CostGroup[], uploadRateCard = true) {
  const { deps } = priceDeps(groups);
  const app = createApp({
    internalSecret: 's',
    statusReader: { read: async () => ({}) as never },
    jwtSecret: SECRET,
    analytics: new AnalyticsUseCases(new InMemoryMessageEventRepository(), () => new Date('2026-11-22T10:00:00.000Z')),
    ...deps,
  });
  if (uploadRateCard) {
    const res = await request(app).post('/costs/rate-cards?effectiveFrom=2026-10-01&currency=USD').set('Authorization', ADMIN).set('Content-Type', 'text/csv').send(syntheticCsv());
    expect(res.status).toBe(201);
  }
  return app;
}
const RANGE = '?from=2026-11-01&to=2026-11-30';

describe.each(['summary', 'daily', 'by-category'])('GET /costs/%s auth', (name) => {
  it('requires a valid token (401) but not the ADMIN permission', async () => {
    const app = await appWith([group()]);
    expect((await request(app).get(`/costs/${name}${RANGE}`)).status).toBe(401);
    expect((await request(app).get(`/costs/${name}${RANGE}`).set('Authorization', 'Bearer nope')).status).toBe(401);
    expect((await request(app).get(`/costs/${name}${RANGE}`).set('Authorization', READER)).status).toBe(200);
  });

  it('rejects an invalid date range with the standard 400 body', async () => {
    const app = await appWith([]);
    const res = await request(app).get(`/costs/${name}?from=2026-11-30&to=2026-11-01`).set('Authorization', READER);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ message: 'from must not be after to' });
    expect((await request(app).get(`/costs/${name}?from=2026-11-01&from=2026-11-02`).set('Authorization', READER)).status).toBe(400);
  });
});

describe('GET /costs/summary [S-MSG-2,4,5,6]', () => {
  it('values billable messages from the uploaded rate card and keeps unknown and free apart', async () => {
    const app = await appWith([
      group({ messages: 2 }), // utility AR: 2 x 0.0022
      group({ pricingType: 'free_customer_service', billable: false, messages: 3 }),
      group({ category: null, pricingType: null, billable: null, messages: 4 }),
      group({ country: 'BR', category: 'marketing', messages: 1 }),
    ]);
    const res = await request(app).get(`/costs/summary${RANGE}`).set('Authorization', READER);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      currency: 'USD',
      basis: 'list_rate',
      totalUsd: 0.0266,
      meta: { usd: 0.0266, billable: 3, free: 3, unknown: 4, estimateUsd: 0.0044 },
      rateCard: { effectiveFrom: '2026-10-01' },
    });
    expect(res.body.meta.unknownByReason).toEqual({ no_pricing: 4, no_market: 0, no_rate: 0 });
  });

  it('shows 0 USD with free messages as data (zero state), distinct from the empty state', async () => {
    const free = await request(await appWith([group({ pricingType: 'free_customer_service', billable: false, messages: 5 })]))
      .get(`/costs/summary${RANGE}`)
      .set('Authorization', READER);
    expect(free.body.meta).toMatchObject({ usd: 0, free: 5, billable: 0, unknown: 0 });
    const empty = await request(await appWith([])).get(`/costs/summary${RANGE}`).set('Authorization', READER);
    expect(empty.body.meta).toMatchObject({ usd: 0, free: 0, billable: 0, unknown: 0 });
  });

  it('prices everything as unknown (never 0) before any rate card is imported', async () => {
    const res = await request(await appWith([group({ messages: 2 })], false)).get(`/costs/summary${RANGE}`).set('Authorization', READER);
    expect(res.body.meta).toMatchObject({ usd: 0, billable: 0, unknown: 2 });
    expect(res.body.rateCard).toBeNull();
  });
});

describe('GET /costs/daily and /costs/by-category [S-MSG-3,11]', () => {
  it('returns one zero-filled entry per day in the range', async () => {
    const app = await appWith([group({ day: '2026-11-05', messages: 2 })]);
    const res = await request(app).get('/costs/daily?from=2026-11-04&to=2026-11-06').set('Authorization', READER);
    expect(res.body).toEqual([
      { date: '2026-11-04', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0 },
      { date: '2026-11-05', metaUsd: 0.0044, messages: 2, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0.0044 },
      { date: '2026-11-06', metaUsd: 0, messages: 0, unknown: 0, modelUsd: 0, modelUnknown: 0, totalUsd: 0 },
    ]);
  });

  it('flags utility as an estimate (list rate) and marketing as not', async () => {
    const app = await appWith([group(), group({ category: 'marketing' })]);
    const res = await request(app).get(`/costs/by-category${RANGE}`).set('Authorization', READER);
    expect(res.body.map((r: { category: string; estimate: boolean }) => [r.category, r.estimate])).toEqual([
      ['marketing', false],
      ['utility', true],
    ]);
    expect(res.body[1].byMarket).toEqual([{ market: 'Argentina', messages: 1, unknown: 0, usd: 0.0022 }]);
    expect(res.body[1].byCountry).toEqual([{ country: 'AR', messages: 1, unknown: 0, usd: 0.0022 }]);
  });
});
