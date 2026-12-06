import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../src/infrastructure/config/env';

const base = { REDIS_URL: 'redis://localhost:6379', INTERNAL_SECRET: 's3cret', AUTH_JWT_SECRET: 'jwt-s3cret' };

describe('loadEnv', () => {
  it('applies defaults: port 4004, group start id 0, TLS off', () => {
    expect(loadEnv(base)).toEqual({
      port: 4004,
      redisUrl: 'redis://localhost:6379',
      internalSecret: 's3cret',
      jwtSecret: 'jwt-s3cret',
      groupStartId: '0',
      pgSsl: false,
      consumerName: expect.stringMatching(/^analytics-/),
      freeTier: { limit: 1000, warningPercent: 80, timeZone: 'America/Argentina/Buenos_Aires' },
      budget: { budgetUsd: null, warningPercent: 80 },
    });
  });

  it('reads PORT, ANALYTICS_GROUP_START_ID and PG_SSL', () => {
    const env = loadEnv({ ...base, PORT: '5000', ANALYTICS_GROUP_START_ID: '1700000000000-0', PG_SSL: 'true' });
    expect(env).toMatchObject({ port: 5000, groupStartId: '1700000000000-0', pgSsl: true });
  });

  it.each(['REDIS_URL', 'INTERNAL_SECRET', 'AUTH_JWT_SECRET'])('fails fast when %s is missing', (name) => {
    const { [name]: _removed, ...rest } = base as Record<string, string>;
    expect(() => loadEnv(rest)).toThrow(name);
  });

  it('rejects a non-numeric PORT', () => {
    expect(() => loadEnv({ ...base, PORT: 'abc' })).toThrow('PORT');
  });
});
