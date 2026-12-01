import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';
import { syntheticCsv, syntheticXlsx } from '../fixtures/rateCardFixtures';

const SECRET = 'jwt-s3cret';
const token = (permissions: string[], sub = 'u1'): string =>
  `Bearer ${jwt.sign({ permissions, email: 'a@b.c' }, SECRET, { algorithm: 'HS256', subject: sub, expiresIn: 900 })}`;
const ADMIN = token(['ADMIN'], 'admin-1');
const WRITER = token(['WRITE'], 'writer-1');

const build = () => {
  const prices = priceDeps();
  const app = createApp({
    internalSecret: 's',
    statusReader: { read: async () => ({}) as never },
    jwtSecret: SECRET,
    analytics: new AnalyticsUseCases(new InMemoryMessageEventRepository(), () => new Date('2026-11-22T10:00:00.000Z')),
    ...prices.deps,
  });
  return { app, repository: prices.repository };
};
const URL = '/costs/rate-cards?effectiveFrom=2026-10-01&currency=USD';

describe('POST /costs/rate-cards [S-MSG-8,10]', () => {
  it('rejects a missing token with 401 and a non-admin with 403, storing nothing', async () => {
    const { app, repository } = build();
    const file = await syntheticXlsx();
    expect((await request(app).post(URL).set('Content-Type', 'application/octet-stream').send(file)).status).toBe(401);
    const forbidden = await request(app).post(URL).set('Authorization', WRITER).set('Content-Type', 'application/octet-stream').send(file);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toEqual({ message: 'Forbidden' });
    expect(repository.imports).toHaveLength(0);
  });

  it('lets an admin upload an XLSX named .csv and returns 201 with the version, rows and sha256', async () => {
    const { app, repository } = build();
    const res = await request(app)
      .post(URL)
      .set('Authorization', ADMIN)
      .set('Content-Type', 'application/octet-stream')
      .set('X-File-Name', 'C:\\downloads\\whatsapp-list-rates-usd.csv')
      .send(await syntheticXlsx());
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ importId: 1, rows: 10, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(repository.imports[0]).toEqual(
      expect.objectContaining({ filename: 'whatsapp-list-rates-usd.csv', importedBy: 'admin-1', effectiveFrom: '2026-10-01', currency: 'USD' }),
    );
  });

  it('accepts a CSV body and names the upload "rate-card" without X-File-Name', async () => {
    const { app, repository } = build();
    const res = await request(app).post(URL).set('Authorization', ADMIN).set('Content-Type', 'text/csv').send(syntheticCsv());
    expect(res.status).toBe(201);
    expect(repository.imports[0]?.filename).toBe('rate-card');
  });

  it('answers 409 when the same file and effective_from are uploaded again', async () => {
    const { app, repository } = build();
    const send = () => request(app).post(URL).set('Authorization', ADMIN).set('Content-Type', 'text/csv').send(syntheticCsv());
    expect((await send()).status).toBe(201);
    const again = await send();
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ message: expect.stringMatching(/already imported/i) });
    expect(repository.imports).toHaveLength(1);
  });

  it.each([
    ['/costs/rate-cards?currency=USD', 400, /effectiveFrom is required/],
    ['/costs/rate-cards?effectiveFrom=2026-10-01', 400, /currency is required/],
    ['/costs/rate-cards?effectiveFrom=2026-10-01&currency=EUR', 400, /only USD/],
    ['/costs/rate-cards?effectiveFrom=yesterday&currency=USD', 400, /YYYY-MM-DD/],
    ['/costs/rate-cards?effectiveFrom=2026-10-01&effectiveFrom=2026-11-01&currency=USD', 400, /effectiveFrom is required/],
  ])('rejects %s with %i and stores nothing [S-MSG-9]', async (url, status, message) => {
    const { app, repository } = build();
    const res = await request(app).post(url).set('Authorization', ADMIN).set('Content-Type', 'text/csv').send(syntheticCsv());
    expect(res.status).toBe(status);
    expect(res.body.message).toMatch(message);
    expect(repository.imports).toHaveLength(0);
  });

  it('rejects an unrecognised layout with 422 and a message naming the header problem [S-MSG-7]', async () => {
    const { app, repository } = build();
    const res = await request(app).post(URL).set('Authorization', ADMIN).set('Content-Type', 'text/csv').send('Country,Price\nChile,1\n');
    expect(res.status).toBe(422);
    expect(res.body.message).toMatch(/header row.*Market/s);
    expect(repository.imports).toHaveLength(0);
  });

  it('rejects a request without a file body (wrong content type) with 400', async () => {
    const { app } = build();
    const res = await request(app).post(URL).set('Authorization', ADMIN).send({ file: 'x' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/file body/i);
  });

  it('rejects an upload over 2 MB with 413', async () => {
    const { app, repository } = build();
    const res = await request(app).post(URL).set('Authorization', ADMIN).set('Content-Type', 'application/octet-stream').send(Buffer.alloc(2 * 1024 * 1024 + 1, 0x41));
    expect(res.status).toBe(413);
    expect(repository.imports).toHaveLength(0);
  });
});

describe('GET /costs/rate-cards [S-MSG-10]', () => {
  it('is admin-only: 401 without a token, 403 for a non-admin', async () => {
    const { app } = build();
    expect((await request(app).get('/costs/rate-cards')).status).toBe(401);
    const forbidden = await request(app).get('/costs/rate-cards').set('Authorization', WRITER);
    expect(forbidden.status).toBe(403);
    expect(forbidden.body).toEqual({ message: 'Forbidden' });
  });

  it('lists imported versions newest first for an admin', async () => {
    const { app } = build();
    const upload = (effectiveFrom: string) =>
      request(app).post(`/costs/rate-cards?effectiveFrom=${effectiveFrom}&currency=USD`).set('Authorization', ADMIN).set('Content-Type', 'text/csv').send(syntheticCsv());
    await upload('2026-10-01');
    await upload('2026-12-01');
    const res = await request(app).get('/costs/rate-cards').set('Authorization', ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.map((i: { effectiveFrom: string }) => i.effectiveFrom)).toEqual(['2026-12-01', '2026-10-01']);
    expect(res.body[0]).toEqual(
      expect.objectContaining({ id: 2, currency: 'USD', rowCount: 10, importedBy: 'admin-1', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    );
  });

  it('returns an empty list before any import', async () => {
    const { app } = build();
    const res = await request(app).get('/costs/rate-cards').set('Authorization', ADMIN);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });
});
