import { resolve } from 'node:path';
import jwt from 'jsonwebtoken';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app';
import { AnalyticsUseCases } from '../../src/application/use-cases/AnalyticsUseCases';
import { MediosUseCases } from '../../src/application/use-cases/MediosUseCases';
import type { MedioRepository } from '../../src/domain/repositories/MedioRepository';
import { PgMigrationDb, loadMigrations, runMigrations } from '../../src/infrastructure/db/migrator';
import { PgMedioRepository } from '../../src/infrastructure/repositories/PgMedioRepository';
import { InMemoryMedioRepository } from '../fakes/InMemoryMedioRepository';
import { InMemoryMessageEventRepository } from '../fakes/InMemoryMessageEventRepository';
import { priceDeps } from '../helpers/appDeps';

/** ADMIN-only CRUD of medios, against the in-memory fake and (with TEST_DATABASE_URL) the real SQL. */
const JWT_SECRET = 'test-jwt-secret';
const sign = (permissions: string[]) =>
  jwt.sign({ email: 'u@example.com', permissions }, JWT_SECRET, { algorithm: 'HS256', subject: 'u1', expiresIn: 900 });
const admin = { Authorization: `Bearer ${sign(['ADMIN'])}` };
const writer = { Authorization: `Bearer ${sign(['WRITE'])}` };

const ventas = { name: 'Ventas', channel: 'whatsapp', sourceKey: '1234567890', tags: ['cliente', 'vip'], feedbackEnabled: false };
const sitio = { name: 'Sitio', channel: 'web', sourceKey: 'widget-home', tags: [], feedbackEnabled: false };

function runSuite(name: string, setup: () => Promise<MedioRepository>) {
  describe(`${name}: /analytics/medios`, () => {
    let app: ReturnType<typeof createApp>;

    beforeEach(async () => {
      const medios = await setup();
      app = createApp({
        internalSecret: 'test-internal-secret',
        statusReader: { read: async () => ({}) as never },
        jwtSecret: JWT_SECRET,
        analytics: new AnalyticsUseCases(new InMemoryMessageEventRepository(), () => new Date()),
        ...priceDeps().deps,
        medios: new MediosUseCases(medios),
      });
    });

    const create = (body: unknown) => request(app).post('/analytics/medios').set(admin).send(body as object);

    it.each(['get', 'post'] as const)('%s requires a JWT', async (method) => {
      expect((await request(app)[method]('/analytics/medios')).status).toBe(401);
    });

    it.each([
      ['get', '/analytics/medios'],
      ['post', '/analytics/medios'],
      ['put', '/analytics/medios/1'],
      ['delete', '/analytics/medios/1'],
    ] as const)('%s %s is ADMIN only', async (method, path) => {
      expect((await request(app)[method](path).set(writer)).status).toBe(403);
    });

    it('creates and lists medios ordered by name', async () => {
      const created = await create(ventas);
      expect(created.status).toBe(201);
      expect(created.body).toEqual({ id: '1', ...ventas });
      await create(sitio);
      const list = await request(app).get('/analytics/medios').set(admin);
      expect(list.status).toBe(200);
      expect(list.body).toEqual([{ id: '2', ...sitio }, { id: '1', ...ventas }]);
    });

    it('trims the name and normalises the tags (trimmed, deduplicated, sorted)', async () => {
      const res = await create({ ...ventas, name: '  Ventas  ', tags: [' vip', 'cliente', 'vip'] });
      expect(res.body).toEqual({ id: '1', ...ventas });
    });

    it('treats missing tags as no tags', async () => {
      const res = await create({ name: 'A', channel: 'web', sourceKey: 'widget-a' });
      expect(res.body.tags).toEqual([]);
    });

    it.each<[unknown, string]>([
      [{ ...ventas, name: '   ' }, 'empty name'],
      [{ ...ventas, name: 'x'.repeat(81) }, 'oversized name'],
      [{ ...ventas, channel: 'sms' }, 'unknown channel'],
      [{ ...ventas, sourceKey: 'abc' }, 'non numeric whatsapp id'],
      [{ ...ventas, sourceKey: 1234567890 }, 'numeric json id'],
      [{ ...sitio, sourceKey: '5491155556666' }, 'web id that looks like a phone number'],
      [{ ...sitio, sourceKey: 'has space' }, 'web id with spaces'],
      [{ ...ventas, tags: 'vip' }, 'tags not an array'],
      [{ ...ventas, tags: [''] }, 'empty tag'],
      [{ ...ventas, tags: ['x'.repeat(41)] }, 'oversized tag'],
      [{ ...ventas, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }, 'too many tags'],
      [{ ...ventas, name: 'a\u0000b' }, 'name with a control character'],
      [[ventas], 'array body'],
    ])('rejects %j (%s) with 400', async (body) => {
      expect((await create(body)).status).toBe(400);
    });

    it('rejects a second medio for the same channel and source key with 409', async () => {
      await create(ventas);
      expect((await create({ ...ventas, name: 'Otro' })).status).toBe(409);
    });

    it('rejects a duplicate name, ignoring case, with 409', async () => {
      await create(ventas);
      expect((await create({ ...sitio, name: 'VENTAS' })).status).toBe(409);
    });

    it('renames and retags a medio', async () => {
      await create(ventas);
      const res = await request(app).put('/analytics/medios/1').set(admin).send({ ...ventas, name: 'Comercial', tags: ['b2b'] });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: '1', ...ventas, name: 'Comercial', tags: ['b2b'] });
    });

    it('rejects an update that collides with another medio with 409', async () => {
      await create(ventas);
      await create(sitio);
      expect((await request(app).put('/analytics/medios/2').set(admin).send({ ...sitio, name: 'Ventas' })).status).toBe(409);
    });

    it('answers 404 when updating or deleting a medio that does not exist', async () => {
      expect((await request(app).put('/analytics/medios/99').set(admin).send(ventas)).status).toBe(404);
      expect((await request(app).delete('/analytics/medios/99').set(admin)).status).toBe(404);
    });

    it.each(['abc', '0', '1.5', '9'.repeat(30)])('rejects the id %s with 400', async (id) => {
      expect((await request(app).delete(`/analytics/medios/${id}`).set(admin)).status).toBe(400);
    });

    it('has feedback off unless asked for', async () => {
      const res = await create({ name: 'A', channel: 'web', sourceKey: 'widget-a' });
      expect(res.body.feedbackEnabled).toBe(false);
    });

    it('turns feedback on and off, and keeps it when an update omits the field', async () => {
      await create(ventas);
      const put = (body: object) => request(app).put('/analytics/medios/1').set(admin).send(body);
      expect((await put({ ...ventas, feedbackEnabled: true })).body.feedbackEnabled).toBe(true);
      const { feedbackEnabled: _omitted, ...withoutFlag } = ventas;
      expect((await put(withoutFlag)).body.feedbackEnabled).toBe(true);
      expect((await put(ventas)).body.feedbackEnabled).toBe(false);
    });

    it('rejects a feedbackEnabled that is not a boolean', async () => {
      expect((await create({ ...ventas, feedbackEnabled: 'yes' })).status).toBe(400);
    });

    it('deletes a medio', async () => {
      await create(ventas);
      expect((await request(app).delete('/analytics/medios/1').set(admin)).status).toBe(204);
      expect((await request(app).get('/analytics/medios').set(admin)).body).toEqual([]);
    });
  });
}

runSuite('in-memory', async () => new InMemoryMedioRepository());

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('real Postgres', () => {
  const schema = 'medios_routes_test';
  let pool: Pool;
  beforeAll(async () => {
    const setup = new Pool({ connectionString: url });
    await setup.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE; CREATE SCHEMA ${schema}`);
    await setup.end();
    pool = new Pool({ connectionString: url, options: `-c search_path=${schema}` });
    await runMigrations(new PgMigrationDb(pool), loadMigrations(resolve(__dirname, '../../migrations')));
  });
  afterAll(async () => pool.end());
  runSuite('Pg', async () => {
    await pool.query('TRUNCATE medios RESTART IDENTITY');
    return new PgMedioRepository(pool);
  });
});
