import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { ApplicationError } from '../../src/application/errors/ApplicationError';
import { createAuthMiddleware, requirePermission, verifyAccessToken } from '../../src/interfaces/http/middlewares/authMiddleware';
import { errorHandler } from '../../src/interfaces/http/middlewares/errorHandler';

const SECRET = 'test-jwt-secret';
const sign = (claims: Record<string, unknown> = {}, options: jwt.SignOptions = {}, secret = SECRET): string =>
  jwt.sign({ email: 'u@example.com', permissions: ['READ'], ...claims }, secret, {
    algorithm: 'HS256',
    subject: 'u1',
    expiresIn: 900,
    ...options,
  });

const app = () => {
  const a = express();
  a.get('/me', createAuthMiddleware(SECRET), (req, res) => {
    res.json(req.auth);
  });
  a.get('/admin', createAuthMiddleware(SECRET), requirePermission('ADMIN'), (_req, res) => {
    res.json({ ok: true });
  });
  a.use(errorHandler);
  return a;
};

describe('createAuthMiddleware [S-REP-2]', () => {
  it('answers 401 {message: "Unauthorized"} without a token', async () => {
    const res = await request(app()).get('/me');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
  });

  it('accepts a Bearer token and exposes sub/email/permissions', async () => {
    const res = await request(app()).get('/me').set('Authorization', `Bearer ${sign()}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sub: 'u1', email: 'u@example.com', permissions: ['READ'] });
  });

  it('accepts the access_token cookie when there is no Authorization header', async () => {
    const res = await request(app()).get('/me').set('Cookie', `theme=dark; access_token=${sign()}`);
    expect(res.status).toBe(200);
  });

  it('accepts a token with no permissions (read-only)', async () => {
    const res = await request(app()).get('/me').set('Authorization', `Bearer ${sign({ permissions: undefined })}`);
    expect(res.status).toBe(200);
    expect(res.body.permissions).toEqual([]);
  });

  it.each([
    ['wrong secret', sign({}, {}, 'other-secret')],
    ['expired', sign({}, { expiresIn: -10 })],
    ['non-HS256 algorithm', sign({}, { algorithm: 'HS512' })],
    ['garbage', 'not.a.jwt'],
  ])('rejects a %s token with 401', async (_label, token) => {
    const res = await request(app()).get('/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ message: 'Unauthorized' });
  });

  it('rejects a token without a subject', async () => {
    const token = jwt.sign({ permissions: [] }, SECRET, { algorithm: 'HS256' });
    expect(verifyAccessToken(token, SECRET)).toBeNull();
  });
});

describe('requirePermission', () => {
  it('answers 403 {message: "Forbidden"} without the permission', async () => {
    const res = await request(app()).get('/admin').set('Authorization', `Bearer ${sign()}`);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ message: 'Forbidden' });
  });

  it('lets a holder of the permission through', async () => {
    const res = await request(app()).get('/admin').set('Authorization', `Bearer ${sign({ permissions: ['ADMIN'] })}`);
    expect(res.status).toBe(200);
  });
});

describe('errorHandler', () => {
  it('maps 4xx body-parser style errors to {message: "Invalid request"} and the rest to 500', async () => {
    const a = express();
    a.get('/bad', (_req, _res, next) => next(Object.assign(new Error('x'), { status: 400 })));
    a.get('/boom', (_req, _res, next) => next(new Error('secret detail')));
    a.get('/app', (_req, _res, next) => next(new ApplicationError('nope', 418)));
    a.use(errorHandler);
    expect((await request(a).get('/bad')).body).toEqual({ message: 'Invalid request' });
    const boom = await request(a).get('/boom');
    expect(boom.status).toBe(500);
    expect(boom.body).toEqual({ message: 'Internal server error' });
    expect((await request(a).get('/app')).status).toBe(418);
  });
});
