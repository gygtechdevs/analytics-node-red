import { hostname } from 'node:os';

export interface Env {
  port: number;
  redisUrl: string;
  /** Shared secret for /internal/* endpoints (X-Internal-Secret). */
  internalSecret: string;
  /** HS256 secret used to verify access tokens (same AUTH_JWT_SECRET as intents/gateway). */
  jwtSecret: string;
  /** Id the ingest group is created at (prod: the stream id at T0; default replays everything). */
  groupStartId: string;
  pgSsl: boolean;
  consumerName: string;
}

function required(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

/**
 * Postgres is configured through the standard PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD
 * variables, which `pg` reads by itself; only PG_SSL is ours.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const port = Number(source.PORT ?? 4004);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Invalid PORT: ${source.PORT}`);
  return {
    port,
    redisUrl: required(source, 'REDIS_URL'),
    internalSecret: required(source, 'INTERNAL_SECRET'),
    jwtSecret: required(source, 'AUTH_JWT_SECRET'),
    groupStartId: source.ANALYTICS_GROUP_START_ID?.trim() || '0',
    pgSsl: source.PG_SSL === 'true',
    consumerName: `analytics-${hostname()}-${process.pid}`,
  };
}
