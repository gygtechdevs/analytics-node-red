import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';

/** R-REP-4: cost endpoints are additive and must not leak into the five parity endpoints. */
const SECRET = 'jwt';
const bearer = `Bearer ${jwt.sign({ permissions: ['ADMIN'] }, SECRET, { algorithm: 'HS256', subject: 'u1', expiresIn: 900 })}`;
const app = createApp({
  internalSecret: 's',
  statusReader: { read: async () => ({}) as never },
  jwtSecret: SECRET,
  analytics: new AnalyticsUseCases(new InMemoryMessageEventRepository(), () => new Date('2026-05-31T10:00:00.000Z')),
  ...priceDeps().deps,
});
const FIVE = ['summary', 'by-channel', 'top-tags', 'daily', 'top-intents'];
/** Analytics reads added after the cutover; they never existed in intents, so they have no golden. */
const INSIGHTS = ['sessions', 'interactions', 'handoffs'];
const COST_ROUTES = ['/costs/summary', '/costs/daily', '/costs/by-category', '/costs/by-model', '/costs/rate-cards', '/costs/rate-cards', '/costs/free-tier', '/costs/budget', '/costs/budget'];

describe('cost endpoints are additive to the five parity read endpoints [R-REP-4]', () => {
  it.each(['/costs/by-vendor', '/costs/models'])('%s is not a route (404)', async (path) => {
    expect((await request(app).get(path).set('Authorization', bearer)).status).toBe(404);
  });

  it.each([...FIVE, ...INSIGHTS])('/analytics/%s ignores cost-style params and carries no cost fields', async (name) => {
    const plain = await request(app).get(`/analytics/${name}?from=2026-05-10&to=2026-05-12`).set('Authorization', bearer);
    const withCost = await request(app)
      .get(`/analytics/${name}?from=2026-05-10&to=2026-05-12&currency=USD&includeCosts=true&basis=list_rate`)
      .set('Authorization', bearer);
    expect(withCost.status).toBe(200);
    expect(withCost.body).toEqual(plain.body);
    expect(JSON.stringify(plain.body)).not.toMatch(/usd|cost|estimate|price/i);
  });

  it('registers only the known analytics routes plus the medio and cost routes', () => {
    // One entry per method: GET + POST on the collection, PUT + DELETE on the item.
    const MEDIO_ROUTES = ['/analytics/medios', '/analytics/medios', '/analytics/medios/:id', '/analytics/medios/:id'];
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
    const routeSources = walk(resolve(__dirname, '../../src/interfaces')).map((f) => readFileSync(f, 'utf8')).join('\n');
    const registered = [...routeSources.matchAll(/router\.(?:get|post|put|delete)\('([^']+)'/g)].map((m) => m[1]);
    expect(registered.sort()).toEqual([...[...FIVE, ...INSIGHTS].map((n) => `/analytics/${n}`), ...COST_ROUTES, ...MEDIO_ROUTES].sort());
  });
});
