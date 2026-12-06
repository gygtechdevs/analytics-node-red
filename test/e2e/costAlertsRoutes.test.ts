import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import { priceDeps } from '../helpers/appDeps';

const SECRET = 'jwt-secret';
const token = jwt.sign({ sub: 'u1', permissions: ['WRITE'] }, SECRET, { algorithm: 'HS256' });

const app = () =>
  createApp({
    internalSecret: 'i',
    jwtSecret: SECRET,
    statusReader: { read: vi.fn() },
    analytics: {} as never,
    ...priceDeps().deps,
  });

describe('GET /costs/free-tier and /costs/budget', () => {
  it.each(['free-tier', 'budget'])('%s requires a valid token', async (name) => {
    expect((await request(app()).get(`/costs/${name}`)).status).toBe(401);
  });

  it('serves the free tier of the current month', async () => {
    const res = await request(app()).get('/costs/free-tier').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ month: '2026-11', limit: 1000, warningPercent: 80, numbers: [] });
  });

  it('serves the budget as disabled by default', async () => {
    const res = await request(app()).get('/costs/budget').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ enabled: false, warningPercent: 80, source: 'default', updatedBy: null, updatedAt: null });
  });
});
