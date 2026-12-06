import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { priceDeps } from '../helpers/appDeps';

const SECRET = 'jwt-secret';
const bearer = (permissions: string[]) => `Bearer ${jwt.sign({ sub: 'admin-7', permissions }, SECRET, { algorithm: 'HS256' })}`;

const setup = () =>
  createApp({
    internalSecret: 'i',
    jwtSecret: SECRET,
    statusReader: { read: vi.fn() },
    analytics: {} as never,
    ...priceDeps().deps,
  });

describe('PUT /costs/budget', () => {
  const body = { budgetUsd: 50, warningPercent: 75 };

  it('is ADMIN only', async () => {
    const app = setup();
    expect((await request(app).put('/costs/budget').send(body)).status).toBe(401);
    expect((await request(app).put('/costs/budget').set('Authorization', bearer(['READ', 'WRITE'])).send(body)).status).toBe(403);
    expect((await request(app).get('/costs/budget').set('Authorization', bearer(['WRITE']))).body.enabled).toBe(false);
  });

  it('saves with the JWT subject and the next read reflects it', async () => {
    const app = setup();
    const saved = await request(app).put('/costs/budget').set('Authorization', bearer(['ADMIN'])).send(body);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ budgetUsd: 50, warningPercent: 75, changedBy: 'admin-7' });
    const read = await request(app).get('/costs/budget').set('Authorization', bearer(['WRITE']));
    expect(read.body).toMatchObject({ enabled: true, budgetUsd: 50, source: 'saved', updatedBy: 'admin-7' });
  });

  it.each([
    ['{"budgetUsd":"50","warningPercent":75}', 'application/json', 400],
    ['{nope', 'application/json', 400],
    ['budgetUsd=50', 'application/x-www-form-urlencoded', 400],
    [`{"budgetUsd":1,"warningPercent":80,"pad":"${'x'.repeat(2000)}"}`, 'application/json', 413],
  ])('refuses %s (%s)', async (raw, type, status) => {
    const res = await request(setup()).put('/costs/budget').set('Authorization', bearer(['ADMIN'])).set('Content-Type', type).send(raw);
    expect(res.status).toBe(status);
  });
});
